import { RemovalPolicy, Stack, StackProps } from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as kms from 'aws-cdk-lib/aws-kms';
import * as logs from 'aws-cdk-lib/aws-logs';
import { Construct } from 'constructs';
import { Config, VPCConfig } from './build-config';

export interface SpokeVPCsStackProps extends StackProps {
  readonly config: Config;
  readonly vpc: VPCConfig;
  readonly transitGateway: ec2.CfnTransitGateway;
  readonly transitGatewayRouteTable: ec2.CfnTransitGatewayRouteTable;
  /** Shared instance role (PreparationStack). */
  readonly instanceRole: iam.IRole;
  /** Shared flow-log delivery role ARN (PreparationStack). */
  readonly flowLogRoleArn: string;
  /** Shared KMS key for the flow-log group (PreparationStack). */
  readonly logsKey: kms.IKey;
}

/**
 * One spoke VPC attached to the Transit Gateway, with a test instance per AZ
 * reachable through Systems Manager, and flow logs to CloudWatch.
 */
export class SpokeVPCsStack extends Stack {
  public readonly vpc: ec2.Vpc;

  constructor(scope: Construct, id: string, props: SpokeVPCsStackProps) {
    super(scope, id, props);
    const { config } = props;

    // VPC: two AZs (parity with the Terraform variant's number_azs = 2),
    // isolated subnets only. 'private' hosts the instances and endpoints,
    // 'tgw' hosts the Transit Gateway attachment ENIs.
    this.vpc = new ec2.Vpc(this, 'Vpc', {
      ipAddresses: ec2.IpAddresses.cidr(props.vpc.CIDR),
      maxAzs: 2,
      subnetConfiguration: [
        { cidrMask: 26, name: 'private', subnetType: ec2.SubnetType.PRIVATE_ISOLATED },
        { cidrMask: 28, name: 'tgw', subnetType: ec2.SubnetType.PRIVATE_ISOLATED },
      ],
      // Keep false: the restriction uses a custom resource, and this sample
      // allows only the read-only attachment lookup. Nothing uses the default SG.
      restrictDefaultSecurityGroup: false,
    });
    const privateSubnets = this.vpc.selectSubnets({ subnetGroupName: 'private' }).subnets;
    const tgwSubnets = this.vpc.selectSubnets({ subnetGroupName: 'tgw' }).subnets;

    // Transit Gateway attachment, associated with and propagating into the
    // explicit route table (the TGW defaults are disabled).
    const attachment = new ec2.CfnTransitGatewayAttachment(this, 'TransitGatewayAttachment', {
      subnetIds: tgwSubnets.map((s) => s.subnetId),
      transitGatewayId: props.transitGateway.attrId,
      vpcId: this.vpc.vpcId,
      tags: [{ key: 'Name', value: `tgw-attachment-${id}` }],
    });
    new ec2.CfnTransitGatewayRouteTableAssociation(this, 'RouteTableAssociation', {
      transitGatewayAttachmentId: attachment.ref,
      transitGatewayRouteTableId: props.transitGatewayRouteTable.ref,
    });
    new ec2.CfnTransitGatewayRouteTablePropagation(this, 'RouteTablePropagation', {
      transitGatewayAttachmentId: attachment.ref,
      transitGatewayRouteTableId: props.transitGatewayRouteTable.ref,
    });

    // Everything leaving the private subnets goes to the Transit Gateway
    // (the other spoke, and on premises over the VPN).
    privateSubnets.forEach((subnet, index) => {
      const route = new ec2.CfnRoute(this, `RouteToTgw${index}`, {
        routeTableId: subnet.routeTable.routeTableId,
        destinationCidrBlock: '0.0.0.0/0',
        transitGatewayId: props.transitGateway.attrId,
      });
      route.addResourceDependency(attachment, 'the attachment must exist before a route can target the Transit Gateway');
    });

    // Security groups. Instances answer ICMP echo requests from the two spokes
    // and from on premises; the endpoints accept HTTPS from the instances only.
    const instanceSg = new ec2.SecurityGroup(this, 'InstanceSecurityGroup', {
      vpc: this.vpc,
      description: 'Test instances: ICMP echo from the spoke VPCs and on premises',
      allowAllOutbound: true,
    });
    for (const cidr of [config.VPCA.CIDR, config.VPCB.CIDR, ...config.Parameters.OnPremisesCidrs]) {
      instanceSg.addIngressRule(ec2.Peer.ipv4(cidr), ec2.Port.icmpType(8), `ICMP echo request from ${cidr}`);
    }
    // No egress rule: interface endpoint ENIs only answer.
    const endpointSg = new ec2.SecurityGroup(this, 'EndpointSecurityGroup', {
      vpc: this.vpc,
      description: 'Systems Manager endpoints: HTTPS from the test instances',
      allowAllOutbound: false,
    });
    endpointSg.addIngressRule(instanceSg, ec2.Port.tcp(443), 'HTTPS from the test instances');

    // Systems Manager endpoints, usable only by principals of this account.
    const endpointPolicy = new iam.PolicyStatement({
      principals: [new iam.AnyPrincipal()],
      actions: ['*'],
      resources: ['*'],
      conditions: { StringEquals: { 'aws:PrincipalAccount': this.account } },
    });
    const services: Array<[string, ec2.InterfaceVpcEndpointAwsService]> = [
      ['Ssm', ec2.InterfaceVpcEndpointAwsService.SSM],
      ['SsmMessages', ec2.InterfaceVpcEndpointAwsService.SSM_MESSAGES],
      ['Ec2Messages', ec2.InterfaceVpcEndpointAwsService.EC2_MESSAGES],
    ];
    for (const [name, service] of services) {
      const endpoint = this.vpc.addInterfaceEndpoint(`${name}Endpoint`, {
        service,
        subnets: { subnets: privateSubnets },
        securityGroups: [endpointSg],
        privateDnsEnabled: true,
        open: false, // no VPC-wide 443 rule; the endpoint SG above admits the instances only
      });
      endpoint.addToPolicy(endpointPolicy);
    }

    // One test instance per AZ: Amazon Linux 2023, IMDSv2 only, encrypted root
    // volume, no key pair (access is through Systems Manager Session Manager).
    privateSubnets.forEach((subnet, index) => {
      new ec2.Instance(this, `Instance${index}`, {
        vpc: this.vpc,
        vpcSubnets: { subnets: [subnet] },
        instanceType: ec2.InstanceType.of(ec2.InstanceClass.T3, ec2.InstanceSize.MICRO),
        machineImage: ec2.MachineImage.latestAmazonLinux2023(),
        securityGroup: instanceSg,
        role: props.instanceRole,
        requireImdsv2: true,
        blockDevices: [{
          deviceName: '/dev/xvda',
          volume: ec2.BlockDeviceVolume.ebs(8, { encrypted: true, volumeType: ec2.EbsDeviceVolumeType.GP3 }),
        }],
        instanceName: `instance-${id}-${index}`,
      });
    });

    // VPC flow logs to a KMS-encrypted log group, 7-day retention. The delivery
    // role is imported immutable: its policy already covers every log group in
    // this account and region, and granting from here would make the two
    // stacks depend on each other.
    const logGroup = new logs.LogGroup(this, 'FlowLogGroup', {
      retention: logs.RetentionDays.ONE_WEEK,
      encryptionKey: props.logsKey,
      removalPolicy: RemovalPolicy.DESTROY,
    });
    const flowLogRole = iam.Role.fromRoleArn(this, 'FlowLogRole', props.flowLogRoleArn, { mutable: false });
    new ec2.FlowLog(this, 'FlowLog', {
      resourceType: ec2.FlowLogResourceType.fromVpc(this.vpc),
      trafficType: ec2.FlowLogTrafficType.ALL,
      destination: ec2.FlowLogDestination.toCloudWatchLogs(logGroup, flowLogRole),
    });
  }
}
