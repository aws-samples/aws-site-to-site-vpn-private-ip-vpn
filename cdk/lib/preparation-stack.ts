import { CfnOutput, Duration, RemovalPolicy, Stack, StackProps } from 'aws-cdk-lib';
import * as dx from 'aws-cdk-lib/aws-directconnect';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as kms from 'aws-cdk-lib/aws-kms';
import { Construct } from 'constructs';
import { Config } from './build-config';
import { TgwAttachmentLookup } from './tgw-attachment-lookup';

export interface PreparationStackProps extends StackProps {
  readonly config: Config;
}

/**
 * Everything the VPN and the spoke VPCs need before they exist: the Direct
 * Connect gateway, the Transit Gateway with its one route table, the DX-TGW
 * association (the VPN transport), the customer gateway, and the IAM/KMS
 * resources shared by both spoke stacks.
 */
export class PreparationStack extends Stack {
  public readonly transitGateway: ec2.CfnTransitGateway;
  public readonly transitGatewayRouteTable: ec2.CfnTransitGatewayRouteTable;
  public readonly customerGateway: ec2.CfnCustomerGateway;
  /** Transit Gateway attachment of the Direct Connect gateway: the VPN's transport. */
  public readonly dxAttachmentId: string;
  public readonly instanceRole: iam.Role;
  public readonly flowLogRole: iam.Role;
  public readonly logsKey: kms.Key;

  constructor(scope: Construct, id: string, props: PreparationStackProps) {
    super(scope, id, props);
    const { AppName, Parameters, ASNNumbers } = props.config;

    // KMS key for every log group in the sample: the two flow-log groups and
    // the two attachment-lookup function groups. 7-day pending window so the
    // sample destroys cleanly; production should use 30 days and RETAIN.
    this.logsKey = new kms.Key(this, 'LogsKey', {
      description: `kms-key-${AppName} (CloudWatch log groups)`,
      enableKeyRotation: true,
      pendingWindow: Duration.days(7),
      removalPolicy: RemovalPolicy.DESTROY,
    });
    // CloudWatch Logs may use the key only for log groups in this account and
    // region (this covers the lookup log groups here and in VpnStack too).
    this.logsKey.addToResourcePolicy(new iam.PolicyStatement({
      sid: 'AllowCloudWatchLogs',
      principals: [new iam.ServicePrincipal(`logs.${this.region}.${this.urlSuffix}`)],
      actions: ['kms:Encrypt*', 'kms:Decrypt*', 'kms:ReEncrypt*', 'kms:GenerateDataKey*', 'kms:Describe*'],
      resources: ['*'], // key policies refer to the key itself
      conditions: {
        ArnLike: { 'kms:EncryptionContext:aws:logs:arn': this.formatArn({ service: 'logs', resource: '*' }) },
      },
    }));

    // AWS SITE-TO-SITE VPN PRIVATE IP VPN WALKTHROUGH

    // Step 1: Direct Connect gateway
    const dxgw = new dx.CfnDirectConnectGateway(this, 'DxGateway', {
      directConnectGatewayName: `dxgw-${AppName}`,
      amazonSideAsn: String(ASNNumbers.AmazonSideDXGW),
    });

    // Step 2: Transit Gateway. Default association/propagation are disabled so
    // that no attachment joins a route table unless this app says so (Step 3
    // relies on that for the Direct Connect attachment).
    this.transitGateway = new ec2.CfnTransitGateway(this, 'TransitGateway', {
      amazonSideAsn: ASNNumbers.AmazonSideTGW,
      defaultRouteTableAssociation: 'disable',
      defaultRouteTablePropagation: 'disable',
      description: `transit_gateway-${AppName}`,
      transitGatewayCidrBlocks: [Parameters.TGWCIDR],
      tags: [{ key: 'Name', value: `transit_gateway-${AppName}` }],
    });

    // The one route table. Spoke VPC attachments and the VPN attachment are
    // associated with it and propagate into it (VpnStack, SpokeVPCsStack).
    this.transitGatewayRouteTable = new ec2.CfnTransitGatewayRouteTable(this, 'TransitGatewayRouteTable', {
      transitGatewayId: this.transitGateway.attrId,
      tags: [{ key: 'Name', value: `tgw-rt-${AppName}` }],
    });

    // Step 3: Associate the Direct Connect gateway with the Transit Gateway.
    // The allowed prefixes are what AWS announces to on premises over Direct
    // Connect: only the TGW CIDR (the VPN's outside addresses). Spoke CIDRs are
    // learned over the VPN, so there is no cleartext path to them.
    // The resulting TGW attachment is deliberately NOT associated with or
    // propagated into the route table: it is only the transport for the VPN.
    const association = new dx.CfnDirectConnectGatewayAssociation(this, 'DxGatewayAssociation', {
      directConnectGatewayId: dxgw.attrDirectConnectGatewayId,
      associatedGatewayId: this.transitGateway.attrId,
      allowedPrefixesToDirectConnectGateway: Parameters.DXPrefixes,
    });

    // Step 3.5: Look up the attachment id the association created (not exposed
    // as a CloudFormation attribute). Needed by the VPN as its transport.
    const dxAttachment = new TgwAttachmentLookup(this, 'DxAttachmentLookup', {
      transitGatewayId: this.transitGateway.attrId,
      resourceType: 'direct-connect-gateway',
      resourceId: dxgw.attrDirectConnectGatewayId,
      attachmentOwner: association,
      logsKey: this.logsKey,
    });
    this.dxAttachmentId = dxAttachment.attachmentId;

    // Step 4: Customer gateway (the on-premises VPN device).
    // CreateCustomerGateway is idempotent on IP + ASN, so this is the same
    // gateway the Terraform variant would create with the same values.
    const asnExtended = ASNNumbers.CustomerSide > 2147483647;
    this.customerGateway = new ec2.CfnCustomerGateway(this, 'CustomerGateway', {
      bgpAsn: asnExtended ? undefined : ASNNumbers.CustomerSide,
      bgpAsnExtended: asnExtended ? ASNNumbers.CustomerSide : undefined,
      ipAddress: Parameters.CGWIP,
      type: 'ipsec.1',
      tags: [{ key: 'Name', value: `customer_gateway-${AppName}` }],
    });

    // SHARED RESOURCES for the spoke VPC stacks (one of each per variant)

    // Instance role: Systems Manager access only. The trust is bound to this
    // account (same shape as the Terraform variant). If the instances do not
    // register with SSM on the first apply, remove the condition (OD-17).
    this.instanceRole = new iam.Role(this, 'InstanceRole', {
      assumedBy: new iam.ServicePrincipal('ec2.amazonaws.com', {
        conditions: { StringEquals: { 'aws:SourceAccount': this.account } },
      }),
      managedPolicies: [iam.ManagedPolicy.fromAwsManagedPolicyName('AmazonSSMManagedInstanceCore')],
    });

    // Flow-log delivery role. The trust conditions bind it to flow logs owned by
    // this account, so another account cannot name it as its delivery role.
    this.flowLogRole = new iam.Role(this, 'FlowLogRole', {
      assumedBy: new iam.ServicePrincipal('vpc-flow-logs.amazonaws.com', {
        conditions: {
          StringEquals: { 'aws:SourceAccount': this.account },
          ArnLike: { 'aws:SourceArn': this.formatArn({ service: 'ec2', resource: 'vpc-flow-log', resourceName: '*' }) },
        },
      }),
    });
    // Write actions are scoped to this account and region's log groups;
    // logs:DescribeLogGroups has no resource-level support, so it gets '*'.
    // No logs:CreateLogGroup: the stacks create the flow-log groups (KMS,
    // 7-day retention). With it, the Flow Logs service recreated both groups
    // unencrypted and without retention after the stacks deleted them.
    this.flowLogRole.addToPolicy(new iam.PolicyStatement({
      actions: ['logs:CreateLogStream', 'logs:PutLogEvents', 'logs:DescribeLogStreams'],
      resources: [this.formatArn({ service: 'logs', resource: '*' })],
    }));
    this.flowLogRole.addToPolicy(new iam.PolicyStatement({
      actions: ['logs:DescribeLogGroups'],
      resources: ['*'],
    }));

    // Outputs, namespaced by AppName for operators. The stacks wire themselves
    // through CDK's generated PreparationStack:ExportsOutput* exports.
    new CfnOutput(this, 'DxGatewayId', {
      value: dxgw.attrDirectConnectGatewayId,
      description: 'Direct Connect gateway id',
      exportName: `${AppName}-dxgw-id`,
    });
    new CfnOutput(this, 'TransitGatewayId', {
      value: this.transitGateway.attrId,
      description: 'Transit Gateway id',
      exportName: `${AppName}-tgw-id`,
    });
    new CfnOutput(this, 'TransitGatewayRouteTableId', {
      value: this.transitGatewayRouteTable.ref,
      description: 'Transit Gateway route table id',
      exportName: `${AppName}-tgw-rt-id`,
    });
    new CfnOutput(this, 'DxAttachmentId', {
      value: this.dxAttachmentId,
      description: 'Transit Gateway attachment of the Direct Connect gateway (VPN transport)',
      exportName: `${AppName}-tgw-dxgw-attachment-id`,
    });
    new CfnOutput(this, 'CustomerGatewayId', {
      value: this.customerGateway.ref,
      description: 'Customer gateway id',
      exportName: `${AppName}-cgw-id`,
    });
  }
}
