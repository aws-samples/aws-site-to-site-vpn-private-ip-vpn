import * as cdk from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { loadConfig } from '../lib/build-config';
import { PreparationStack } from '../lib/preparation-stack';
import { VpnStack } from '../lib/private-vpn-stack';
import { SpokeVPCsStack } from '../lib/spoke-vpcs-stack';

// Same wiring as bin/private-site-to-site-vpn.ts, with the sample configuration.
const config = loadConfig('parameters');
const app = new cdk.App({
  context: { '@aws-cdk/customresources:installLatestAwsSdkDefault': false },
});
const preparation = new PreparationStack(app, 'PreparationStack', { config });
const vpn = new VpnStack(app, 'VpnStack', {
  config,
  transitGateway: preparation.transitGateway,
  transitGatewayRouteTable: preparation.transitGatewayRouteTable,
  customerGateway: preparation.customerGateway,
  transportAttachmentId: preparation.dxAttachmentId,
  logsKey: preparation.logsKey,
});
const spokeA = new SpokeVPCsStack(app, 'SpokeVPC-A', {
  config,
  vpc: config.VPCA,
  transitGateway: preparation.transitGateway,
  transitGatewayRouteTable: preparation.transitGatewayRouteTable,
  instanceRole: preparation.instanceRole,
  flowLogRoleArn: preparation.flowLogRole.roleArn,
  logsKey: preparation.logsKey,
});
const spokeB = new SpokeVPCsStack(app, 'SpokeVPC-B', {
  config,
  vpc: config.VPCB,
  transitGateway: preparation.transitGateway,
  transitGatewayRouteTable: preparation.transitGatewayRouteTable,
  instanceRole: preparation.instanceRole,
  flowLogRoleArn: preparation.flowLogRole.roleArn,
  logsKey: preparation.logsKey,
});

const templates = {
  PreparationStack: Template.fromStack(preparation),
  VpnStack: Template.fromStack(vpn),
  'SpokeVPC-A': Template.fromStack(spokeA),
  'SpokeVPC-B': Template.fromStack(spokeB),
};

const PARTITION_ARN_PREFIX = ['arn:', { Ref: 'AWS::Partition' }];

describe('every stack', () => {
  test.each(Object.entries(templates))('%s has no custom resource other than the attachment lookup', (name, template) => {
    template.resourceCountIs('AWS::CloudFormation::CustomResource', 0);
    const lookups = template.findResources('Custom::AWS');
    const expected = name === 'PreparationStack' || name === 'VpnStack' ? 1 : 0;
    expect(Object.keys(lookups)).toHaveLength(expected);
    for (const lookup of Object.values(lookups)) {
      expect(lookup.Properties.InstallLatestAwsSdk).toBe(false);
      expect(lookup.Properties.Delete).toBeUndefined();
      expect(JSON.stringify(lookup.Properties.Create)).toContain('describeTransitGatewayAttachments');
      expect(JSON.stringify(lookup.Properties.Create)).toContain('TransitGatewayAttachments.0.TransitGatewayAttachmentId');
    }
    // No role in any stack may create, delete or read (PSKs!) VPN connections or DX gateways.
    const statements = JSON.stringify({ ...template.findResources('AWS::IAM::Policy'), ...template.findResources('AWS::IAM::Role') });
    expect(statements).not.toMatch(/DeleteVpnConnection|DeleteDirectConnectGateway|CreateVpnConnection|describeVpnConnections/i);
  });

  test.each(Object.entries(templates))('%s lookup function logs to a KMS-encrypted log group with 7-day retention', (name, template) => {
    const functions = template.findResources('AWS::Lambda::Function');
    if (name !== 'PreparationStack' && name !== 'VpnStack') {
      expect(Object.keys(functions)).toHaveLength(0);
      return;
    }
    expect(Object.keys(functions)).toHaveLength(1);
    const logGroupRef = Object.values(functions)[0].Properties.LoggingConfig.LogGroup.Ref as string;
    expect(logGroupRef).toMatch(/AttachmentLookupLogGroup/);
    const keyArn = name === 'PreparationStack'
      ? { 'Fn::GetAtt': [Match.stringLikeRegexp('^LogsKey'), 'Arn'] }
      : { 'Fn::ImportValue': Match.stringLikeRegexp('^PreparationStack:.*LogsKey.*Arn') };
    template.hasResource('AWS::Logs::LogGroup', {
      Properties: { RetentionInDays: 7, KmsKeyId: keyArn },
      DeletionPolicy: 'Delete',
    });
    expect(template.toJSON().Resources[logGroupRef].Type).toBe('AWS::Logs::LogGroup');
  });

  test.each(Object.entries(templates))('%s is environment-agnostic', (_name, template) => {
    expect(JSON.stringify(template.toJSON())).not.toMatch(/\b\d{12}\b/);
  });

  test.each(Object.entries(templates))('%s has no security group rule open to 0.0.0.0/0', (_name, template) => {
    for (const sg of Object.values(template.findResources('AWS::EC2::SecurityGroup'))) {
      for (const rule of sg.Properties.SecurityGroupIngress ?? []) {
        expect(rule.CidrIp).not.toBe('0.0.0.0/0');
      }
    }
    for (const rule of Object.values(template.findResources('AWS::EC2::SecurityGroupIngress'))) {
      expect(rule.Properties.CidrIp).not.toBe('0.0.0.0/0');
    }
  });

  test.each(Object.entries(templates))('%s names exports with the AppName prefix', (name, template) => {
    const outputs = template.findOutputs('*');
    for (const [id, output] of Object.entries(outputs)) {
      if (id.startsWith('ExportsOutput')) continue; // CDK-generated cross-stack exports
      expect(output.Export.Name).toMatch(new RegExp(`^${config.AppName}-`));
    }
    expect(JSON.stringify(template.toJSON())).not.toContain('Fn::ImportValue":"tgwid');
    void name;
  });
});

describe('PreparationStack', () => {
  const template = templates.PreparationStack;

  test('Transit Gateway has both route-table defaults disabled and one explicit route table', () => {
    template.hasResourceProperties('AWS::EC2::TransitGateway', {
      AmazonSideAsn: config.ASNNumbers.AmazonSideTGW,
      DefaultRouteTableAssociation: 'disable',
      DefaultRouteTablePropagation: 'disable',
      TransitGatewayCidrBlocks: [config.Parameters.TGWCIDR],
    });
    template.resourceCountIs('AWS::EC2::TransitGatewayRouteTable', 1);
    // The Direct Connect attachment is never associated or propagated.
    template.resourceCountIs('AWS::EC2::TransitGatewayRouteTableAssociation', 0);
    template.resourceCountIs('AWS::EC2::TransitGatewayRouteTablePropagation', 0);
  });

  test('Direct Connect gateway and association are native resources with allowed prefixes = TGW CIDR', () => {
    template.hasResourceProperties('AWS::DirectConnect::DirectConnectGateway', {
      AmazonSideAsn: String(config.ASNNumbers.AmazonSideDXGW),
      DirectConnectGatewayName: `dxgw-${config.AppName}`,
    });
    template.hasResourceProperties('AWS::DirectConnect::DirectConnectGatewayAssociation', {
      AllowedPrefixesToDirectConnectGateway: [config.Parameters.TGWCIDR],
      AssociatedGatewayId: { 'Fn::GetAtt': ['TransitGateway', 'Id'] },
      DirectConnectGatewayId: { 'Fn::GetAtt': ['DxGateway', 'DirectConnectGatewayId'] },
    });
  });

  test('attachment lookup runs after the association and may only describe attachments', () => {
    template.hasResource('Custom::AWS', {
      DependsOn: Match.arrayWith(['DxGatewayAssociation']),
    });
    template.hasResourceProperties('AWS::IAM::Policy', {
      PolicyDocument: {
        Statement: [{ Action: 'ec2:DescribeTransitGatewayAttachments', Effect: 'Allow', Resource: '*' }],
      },
    });
  });

  test('customer gateway uses the configured on-premises values', () => {
    template.hasResourceProperties('AWS::EC2::CustomerGateway', {
      BgpAsn: config.ASNNumbers.CustomerSide,
      IpAddress: config.Parameters.CGWIP,
      Type: 'ipsec.1',
    });
  });

  test('instance role trusts EC2 for this account only and has exactly one managed policy: AmazonSSMManagedInstanceCore', () => {
    const role = template.findResources('AWS::IAM::Role', {
      Properties: { AssumeRolePolicyDocument: { Statement: [{ Principal: { Service: 'ec2.amazonaws.com' } }] } },
    });
    expect(Object.keys(role)).toHaveLength(1);
    expect(Object.values(role)[0].Properties.AssumeRolePolicyDocument.Statement).toEqual([{
      Action: 'sts:AssumeRole',
      Effect: 'Allow',
      Principal: { Service: 'ec2.amazonaws.com' },
      Condition: { StringEquals: { 'aws:SourceAccount': { Ref: 'AWS::AccountId' } } },
    }]);
    const arns = Object.values(role)[0].Properties.ManagedPolicyArns;
    expect(arns).toHaveLength(1);
    expect(JSON.stringify(arns)).toContain(':iam::aws:policy/AmazonSSMManagedInstanceCore');
    expect(JSON.stringify(arns)).toContain('AWS::Partition');
  });

  test('flow-log role trusts the service only for this account\'s flow logs', () => {
    template.hasResourceProperties('AWS::IAM::Role', {
      AssumeRolePolicyDocument: {
        Statement: [{
          Action: 'sts:AssumeRole',
          Effect: 'Allow',
          Principal: { Service: 'vpc-flow-logs.amazonaws.com' },
          Condition: {
            StringEquals: { 'aws:SourceAccount': { Ref: 'AWS::AccountId' } },
            ArnLike: {
              'aws:SourceArn': { 'Fn::Join': ['', [...PARTITION_ARN_PREFIX, ':ec2:', { Ref: 'AWS::Region' }, ':', { Ref: 'AWS::AccountId' }, ':vpc-flow-log/*']] },
            },
          },
        }],
      },
    });
    // write actions scoped to this account/region, no logs:CreateLogGroup (OD-25);
    // DescribeLogGroups (no resource-level support) on '*'
    template.hasResourceProperties('AWS::IAM::Policy', {
      PolicyDocument: {
        Statement: [
          {
            Action: ['logs:CreateLogStream', 'logs:PutLogEvents', 'logs:DescribeLogStreams'],
            Effect: 'Allow',
            Resource: { 'Fn::Join': ['', [...PARTITION_ARN_PREFIX, ':logs:', { Ref: 'AWS::Region' }, ':', { Ref: 'AWS::AccountId' }, ':*']] },
          },
          { Action: 'logs:DescribeLogGroups', Effect: 'Allow', Resource: '*' },
        ],
      },
    });
  });

  test('KMS key: root admin, CloudWatch Logs with encryption-context condition, 7-day pending window', () => {
    template.resourceCountIs('AWS::KMS::Key', 1);
    template.hasResourceProperties('AWS::KMS::Key', {
      EnableKeyRotation: true,
      PendingWindowInDays: 7,
      KeyPolicy: {
        Statement: Match.arrayWith([
          Match.objectLike({ Action: 'kms:*', Principal: { AWS: Match.anyValue() } }),
          Match.objectLike({
            Sid: 'AllowCloudWatchLogs',
            Condition: { ArnLike: { 'kms:EncryptionContext:aws:logs:arn': Match.anyValue() } },
          }),
        ]),
      },
    });
    template.hasResource('AWS::KMS::Key', { DeletionPolicy: 'Delete' });
  });
});

describe('VpnStack', () => {
  const template = templates.VpnStack;

  test('VPN is a native private IP VPN over the Direct Connect attachment with pinned tunnel options', () => {
    const tunnel = {
      IKEVersions: [{ Value: 'ikev2' }],
      Phase1EncryptionAlgorithms: [{ Value: 'AES256-GCM-16' }],
      Phase2EncryptionAlgorithms: [{ Value: 'AES256-GCM-16' }],
      Phase1IntegrityAlgorithms: [{ Value: 'SHA2-384' }],
      Phase2IntegrityAlgorithms: [{ Value: 'SHA2-384' }],
      Phase1DHGroupNumbers: [{ Value: 20 }, { Value: 21 }],
      Phase2DHGroupNumbers: [{ Value: 20 }, { Value: 21 }],
      StartupAction: 'start',
    };
    template.resourceCountIs('AWS::EC2::VPNConnection', 1);
    template.hasResourceProperties('AWS::EC2::VPNConnection', {
      Type: 'ipsec.1',
      OutsideIpAddressType: 'PrivateIpv4',
      PreSharedKeyStorage: 'SecretsManager',
      TransportTransitGatewayAttachmentId: { 'Fn::ImportValue': Match.stringLikeRegexp('^PreparationStack:.*DxAttachmentLookup.*TransitGatewayAttachmentId') },
      TransitGatewayId: { 'Fn::ImportValue': Match.stringLikeRegexp('^PreparationStack:.*TransitGatewayId') },
      CustomerGatewayId: { 'Fn::ImportValue': Match.stringLikeRegexp('^PreparationStack:.*CustomerGateway') },
      VpnTunnelOptionsSpecifications: [tunnel, tunnel],
    });
    const props = Object.values(template.findResources('AWS::EC2::VPNConnection'))[0].Properties;
    expect(props.VpnTunnelOptionsSpecifications[0].PreSharedKey).toBeUndefined();
    expect(props.VpnTunnelOptionsSpecifications[0].TunnelInsideCidr).toBeUndefined();
  });

  test('VPN attachment is associated with and propagates into the explicit route table', () => {
    const attachmentId = { 'Fn::GetAtt': [Match.stringLikeRegexp('^VpnAttachmentLookup'), 'TransitGatewayAttachments.0.TransitGatewayAttachmentId'] };
    const routeTableId = { 'Fn::ImportValue': Match.stringLikeRegexp('^PreparationStack:.*TransitGatewayRouteTable') };
    template.resourceCountIs('AWS::EC2::TransitGatewayRouteTableAssociation', 1);
    template.resourceCountIs('AWS::EC2::TransitGatewayRouteTablePropagation', 1);
    template.hasResourceProperties('AWS::EC2::TransitGatewayRouteTableAssociation', { TransitGatewayAttachmentId: attachmentId, TransitGatewayRouteTableId: routeTableId });
    template.hasResourceProperties('AWS::EC2::TransitGatewayRouteTablePropagation', { TransitGatewayAttachmentId: attachmentId, TransitGatewayRouteTableId: routeTableId });
    template.hasResource('Custom::AWS', { DependsOn: Match.arrayWith(['PrivateIpVpn']) });
  });
});

describe.each([
  ['SpokeVPC-A', templates['SpokeVPC-A'], config.VPCA.CIDR],
  ['SpokeVPC-B', templates['SpokeVPC-B'], config.VPCB.CIDR],
])('%s', (_name, template, cidr) => {
  test('VPC with two AZs and isolated subnets only', () => {
    template.hasResourceProperties('AWS::EC2::VPC', { CidrBlock: cidr });
    template.resourceCountIs('AWS::EC2::InternetGateway', 0);
    template.resourceCountIs('AWS::EC2::NatGateway', 0);
    // two 'private' + two 'tgw' subnets, one of each per AZ
    template.resourceCountIs('AWS::EC2::Subnet', 4);
    const azs = Object.values(template.findResources('AWS::EC2::Subnet')).map((s) => JSON.stringify(s.Properties.AvailabilityZone));
    expect(new Set(azs).size).toBe(2);
    template.hasResourceProperties('AWS::EC2::TransitGatewayAttachment', {
      SubnetIds: [{ Ref: Match.stringLikeRegexp('^Vpctgw.*Subnet1') }, { Ref: Match.stringLikeRegexp('^Vpctgw.*Subnet2') }],
    });
  });

  test('attachment is associated with and propagates into the explicit route table', () => {
    template.resourceCountIs('AWS::EC2::TransitGatewayAttachment', 1);
    const routeTableId = { 'Fn::ImportValue': Match.stringLikeRegexp('^PreparationStack:.*TransitGatewayRouteTable') };
    template.hasResourceProperties('AWS::EC2::TransitGatewayRouteTableAssociation', {
      TransitGatewayAttachmentId: { Ref: 'TransitGatewayAttachment' },
      TransitGatewayRouteTableId: routeTableId,
    });
    template.hasResourceProperties('AWS::EC2::TransitGatewayRouteTablePropagation', {
      TransitGatewayAttachmentId: { Ref: 'TransitGatewayAttachment' },
      TransitGatewayRouteTableId: routeTableId,
    });
  });

  test('each private subnet routes 0.0.0.0/0 to the Transit Gateway after the attachment exists', () => {
    template.resourceCountIs('AWS::EC2::Route', 2);
    template.allResources('AWS::EC2::Route', {
      Properties: {
        DestinationCidrBlock: '0.0.0.0/0',
        TransitGatewayId: { 'Fn::ImportValue': Match.stringLikeRegexp('^PreparationStack:.*TransitGatewayId') },
      },
      DependsOn: Match.arrayWith(['TransitGatewayAttachment']),
    });
  });

  test('one AL2023 instance per AZ (two), IMDSv2, encrypted root volume, shared SSM role', () => {
    template.resourceCountIs('AWS::EC2::Instance', 2);
    template.allResourcesProperties('AWS::EC2::Instance', {
      InstanceType: 't3.micro',
      BlockDeviceMappings: [{ DeviceName: '/dev/xvda', Ebs: Match.objectLike({ Encrypted: true }) }],
    });
    const subnets = Object.values(template.findResources('AWS::EC2::Instance')).map((i) => JSON.stringify(i.Properties.SubnetId));
    expect(new Set(subnets).size).toBe(2);
    template.allResourcesProperties('AWS::EC2::LaunchTemplate', {
      LaunchTemplateData: { MetadataOptions: { HttpTokens: 'required' } },
    });
    template.hasResourceProperties('AWS::IAM::InstanceProfile', {
      Roles: [{ 'Fn::ImportValue': Match.stringLikeRegexp('^PreparationStack:.*InstanceRole') }],
    });
    template.resourceCountIs('AWS::IAM::Role', 0);
    const parameters = template.toJSON().Parameters ?? {};
    expect(JSON.stringify(parameters)).toContain('/aws/service/ami-amazon-linux-latest/al2023-ami-kernel');
  });

  test('instance SG admits ICMP echo requests from the spokes and on premises only', () => {
    const expectedSources = [config.VPCA.CIDR, config.VPCB.CIDR, ...config.Parameters.OnPremisesCidrs];
    template.hasResourceProperties('AWS::EC2::SecurityGroup', {
      GroupDescription: Match.stringLikeRegexp('^Test instances'),
      SecurityGroupIngress: expectedSources.map((source) => ({
        CidrIp: source, IpProtocol: 'icmp', FromPort: 8, ToPort: -1, Description: Match.anyValue(),
      })),
    });
    expect(JSON.stringify(template.findResources('AWS::EC2::SecurityGroup'))).not.toMatch(/"FromPort":80[,}]/);
  });

  test('endpoint SG admits HTTPS from the instance SG only and has no egress rule', () => {
    template.hasResourceProperties('AWS::EC2::SecurityGroup', {
      GroupDescription: Match.stringLikeRegexp('^Systems Manager endpoints'),
      SecurityGroupIngress: Match.absent(),
      // allowAllOutbound: false; CDK emits the no-op ICMP 252 rule that disables the implicit allow-all
      SecurityGroupEgress: [Match.objectLike({ CidrIp: '255.255.255.255/32', IpProtocol: 'icmp', FromPort: 252, ToPort: 86 })],
    });
    template.resourceCountIs('AWS::EC2::SecurityGroupEgress', 0);
    template.resourceCountIs('AWS::EC2::SecurityGroupIngress', 1);
    template.hasResourceProperties('AWS::EC2::SecurityGroupIngress', {
      IpProtocol: 'tcp', FromPort: 443, ToPort: 443,
      SourceSecurityGroupId: { 'Fn::GetAtt': [Match.stringLikeRegexp('^InstanceSecurityGroup'), 'GroupId'] },
      GroupId: { 'Fn::GetAtt': [Match.stringLikeRegexp('^EndpointSecurityGroup'), 'GroupId'] },
    });
  });

  test('three SSM interface endpoints with private DNS and an account-scoped policy', () => {
    template.resourceCountIs('AWS::EC2::VPCEndpoint', 3);
    for (const service of ['ssm', 'ssmmessages', 'ec2messages']) {
      template.hasResourceProperties('AWS::EC2::VPCEndpoint', {
        VpcEndpointType: 'Interface',
        PrivateDnsEnabled: true,
        ServiceName: { 'Fn::Join': ['', ['com.amazonaws.', { Ref: 'AWS::Region' }, `.${service}`]] },
        PolicyDocument: {
          Statement: [{
            Action: '*', Effect: 'Allow', Resource: '*', Principal: { AWS: '*' },
            Condition: { StringEquals: { 'aws:PrincipalAccount': { Ref: 'AWS::AccountId' } } },
          }],
        },
      });
    }
  });

  test('flow log to a KMS-encrypted CloudWatch log group with 7-day retention and the shared role', () => {
    template.resourceCountIs('AWS::EC2::FlowLog', 1);
    template.hasResourceProperties('AWS::Logs::LogGroup', {
      RetentionInDays: 7,
      KmsKeyId: { 'Fn::ImportValue': Match.stringLikeRegexp('^PreparationStack:.*LogsKey.*Arn') },
    });
    template.hasResourceProperties('AWS::EC2::FlowLog', {
      ResourceType: 'VPC',
      TrafficType: 'ALL',
      LogDestinationType: 'cloud-watch-logs',
      LogGroupName: { Ref: Match.stringLikeRegexp('^FlowLogGroup') },
      DeliverLogsPermissionArn: { 'Fn::ImportValue': Match.stringLikeRegexp('^PreparationStack:.*FlowLogRole.*Arn') },
    });
  });
});
