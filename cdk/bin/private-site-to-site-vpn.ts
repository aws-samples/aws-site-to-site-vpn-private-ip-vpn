#!/usr/bin/env node
import 'source-map-support/register';
import * as cdk from 'aws-cdk-lib';
import { loadConfig } from '../lib/build-config';
import { PreparationStack } from '../lib/preparation-stack';
import { VpnStack } from '../lib/private-vpn-stack';
import { SpokeVPCsStack } from '../lib/spoke-vpcs-stack';

const app = new cdk.App();

// `-c config=<name>` selects config/<name>.yaml; the sample file is the default.
const configName: string = app.node.tryGetContext('config') ?? 'parameters';
const config = loadConfig(configName);

cdk.Tags.of(app).add('App', config.AppName);

// Stacks are environment-agnostic: deploy with the CLI's current account/region.
// Deploy order: PreparationStack -> VpnStack -> SpokeVPC-A -> SpokeVPC-B.
const preparation = new PreparationStack(app, 'PreparationStack', { config });

new VpnStack(app, 'VpnStack', {
  config,
  transitGateway: preparation.transitGateway,
  transitGatewayRouteTable: preparation.transitGatewayRouteTable,
  customerGateway: preparation.customerGateway,
  transportAttachmentId: preparation.dxAttachmentId,
  logsKey: preparation.logsKey,
});

for (const [name, vpc] of [['SpokeVPC-A', config.VPCA], ['SpokeVPC-B', config.VPCB]] as const) {
  new SpokeVPCsStack(app, name, {
    config,
    vpc,
    transitGateway: preparation.transitGateway,
    transitGatewayRouteTable: preparation.transitGatewayRouteTable,
    instanceRole: preparation.instanceRole,
    flowLogRoleArn: preparation.flowLogRole.roleArn,
    logsKey: preparation.logsKey,
  });
}
