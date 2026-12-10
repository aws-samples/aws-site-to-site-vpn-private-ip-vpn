import { Duration, RemovalPolicy } from 'aws-cdk-lib';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as kms from 'aws-cdk-lib/aws-kms';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as cr from 'aws-cdk-lib/custom-resources';
import { Construct, IDependable } from 'constructs';

export interface TgwAttachmentLookupProps {
  /** Transit Gateway the attachment belongs to. */
  readonly transitGatewayId: string;
  /** EC2 attachment resource type, e.g. 'direct-connect-gateway' or 'vpn'. */
  readonly resourceType: 'direct-connect-gateway' | 'vpn';
  /** Id of the attached resource (Direct Connect gateway id or VPN connection id). */
  readonly resourceId: string;
  /**
   * The CloudFormation resource that creates the attachment. The lookup runs
   * only after it is CREATE_COMPLETE, which CloudFormation reports once the
   * service has created the attachment.
   */
  readonly attachmentOwner: IDependable;
  /**
   * KMS key for the provider function's log group. The key policy must allow
   * CloudWatch Logs for log groups in this account and region.
   */
  readonly logsKey: kms.IKey;
}

/**
 * Read-only lookup of a Transit Gateway attachment id.
 *
 * Neither AWS::DirectConnect::DirectConnectGatewayAssociation nor
 * AWS::EC2::VPNConnection exposes the Transit Gateway attachment it creates, so
 * this is the one custom resource in the sample. It only calls
 * ec2:DescribeTransitGatewayAttachments (never describeVpnConnections, which
 * returns pre-shared keys), stores a single response field, and has no delete
 * handler because it owns nothing.
 */
export class TgwAttachmentLookup extends Construct {
  /** The TransitGatewayAttachmentId, resolved at deploy time. */
  public readonly attachmentId: string;

  constructor(scope: Construct, id: string, props: TgwAttachmentLookupProps) {
    super(scope, id);

    const describe: cr.AwsSdkCall = {
      service: 'EC2',
      action: 'describeTransitGatewayAttachments',
      parameters: {
        Filters: [
          { Name: 'transit-gateway-id', Values: [props.transitGatewayId] },
          { Name: 'resource-type', Values: [props.resourceType] },
          { Name: 'resource-id', Values: [props.resourceId] },
        ],
      },
      // Deterministic: the same attachment always maps to the same physical id,
      // so an unrelated update never replaces this resource.
      physicalResourceId: cr.PhysicalResourceId.of(`${props.resourceType}-attachment:${props.resourceId}`),
      outputPaths: ['TransitGatewayAttachments.0.TransitGatewayAttachmentId'],
    };

    // Explicit log group for the provider function: bounded retention and
    // encrypted like every other log group in the sample. The response logged
    // there holds attachment metadata only.
    const logGroup = new logs.LogGroup(this, 'LogGroup', {
      retention: logs.RetentionDays.ONE_WEEK,
      encryptionKey: props.logsKey,
      removalPolicy: RemovalPolicy.DESTROY,
    });

    const lookup = new cr.AwsCustomResource(this, 'Resource', {
      onCreate: describe,
      onUpdate: describe,
      logGroup,
      // The provider runtime's bundled SDK is used; nothing is fetched from npm at deploy time.
      installLatestAwsSdk: false,
      policy: cr.AwsCustomResourcePolicy.fromStatements([
        new iam.PolicyStatement({
          actions: ['ec2:DescribeTransitGatewayAttachments'],
          resources: ['*'], // Describe* calls do not support resource-level permissions.
        }),
      ]),
      timeout: Duration.minutes(2),
    });
    this.node.addDependency(props.attachmentOwner);

    this.attachmentId = lookup.getResponseField('TransitGatewayAttachments.0.TransitGatewayAttachmentId');
  }
}
