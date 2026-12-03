# AWS Site-to-Site VPN Private IP VPN

This sample contains [Terraform](./terraform) and [AWS CDK](./cdk) code to deploy an AWS Site-to-Site VPN Private IP VPN over AWS Direct Connect. In both examples, the following resources are created by default:

- Direct Connect gateway. By default, both examples create a new Direct Connect gateway resource. If you want to test this code over an existing Direct Connect gateway, check each specific example to understand how you can configure this.
- Customer gateway, and **AWS Site-to-Site VPN Private IP VPN**. Both tunnels are pinned to IKEv2 with AES256-GCM-16, SHA2-384 and Diffie-Hellman groups 20/21, and the pre-shared keys are stored in AWS Secrets Manager and are not exposed in outputs. The Terraform state holds only `*****REDACTED*****` markers for the tunnel keys, plus the sensitive `customer_gateway_configuration` attribute (observed on apply), so protect the state (and CloudFormation describe output) accordingly. The service deletes the secret when the VPN is destroyed (observed).
- AWS Transit Gateway, and one Transit Gateway Route Table where the spoke VPCs and the VPN are associated and propagate their routes. The Direct Connect gateway attachment is deliberately kept out of that table (see *Routing design*).
- Two Spoke VPCs, each in two Availability Zones with one EC2 instance per Availability Zone (Amazon Linux 2023), VPC endpoints (AWS Systems Manager) to test the end-to-end connectivity, and VPC Flow Logs to a KMS-encrypted CloudWatch log group.

In both examples, the following variables are defined with default values:

- ASN numbers: AWS-side (for the Transit Gateway and the Direct Connect gateway), and customer-side (for the Customer gateway).
- Transit Gateway CIDR block (`10.255.255.0/24`) - used for the private Outer IPs when creating the VPN.
- Allowed prefixes - AWS-side CIDR blocks announced to on premises by the Direct Connect gateway. Default: the Transit Gateway CIDR only.
- Customer gateway IP (`10.100.0.1`) - use the private IP of your device on premises.
- On-premises CIDRs (`10.100.0.0/16`) - the prefixes reachable through the VPN.

Feel free to change these variables (check each example to see how you can do that) to build the Private IP VPN connection with values from your hybrid network. Both examples reject overlapping spoke, Transit Gateway and on-premises ranges, and a Customer gateway IP outside the on-premises ranges.

![Architecture diagram](./images/aws_s2s_private_ip_vpn.png)

**The resources deployed and the architectural pattern they follow is purely for demonstration/testing purposes**. Take it as an example on how to create all the necessary resources to build a Private IP VPN on top of a Direct Connect connection. The AWS Direct Connect connection and Transit VIF required to finish the end-to-end connectivity are not built in this example. The configuration of the VPN tunnels in the on-premises routers is done as an usual AWS Site-to-Site VPN connection (check the documentation in the *References* section).

## Routing design

The Direct Connect gateway attachment to the Transit Gateway is only the **transport** for the Private IP VPN: the IPsec tunnels run over it, and by default the only prefix announced to on premises over Direct Connect is the Transit Gateway CIDR (the VPN outside addresses). Both variants reject allowed prefixes that overlap a spoke VPC CIDR, are not RFC 1918, or do not cover the Transit Gateway CIDR. The Transit Gateway has default route-table association and propagation disabled, and only the spoke VPC attachments and the VPN attachment are associated with, and propagate into, the single route table. Because the Direct Connect gateway attachment is never associated or propagated, no route exists that could carry spoke traffic in cleartext over the Direct Connect underlay, in either direction, even while the tunnels are down. Keep it that way when you adapt the sample: adding the spoke CIDRs to the allowed prefixes, or enabling the Transit Gateway defaults, reopens that path.

## Customer gateway prerequisite

The on-premises device must support the pinned tunnel proposal (IKEv2, AES256-GCM-16, SHA2-384, DH groups 20 and 21); the AWS default set, which includes IKEv1, is not offered. Adjust the tunnel options in the code if your device needs a different set. The tunnels are started from the AWS side, and the pre-shared keys are read from the Secrets Manager secret referenced in the outputs.

## Upgrading from an earlier version

Both variants moved to current toolchains (Terraform: `hashicorp/aws` 6.x and `aws-ia/vpc/aws` 4.9.0; CDK: `aws-cdk-lib` 2.278 with CloudFormation L1 resources instead of custom resources) and are not state-compatible with the previous code. Run `terraform destroy` / `cdk destroy` with the old code first, then deploy with the new code. Do not apply the new code over an existing deployment.

## Deleting the deployment

In the Terraform variant, `terraform destroy` waits 90 seconds between deleting the VPN and deleting the Direct Connect gateway association: Direct Connect still reports the Private IP VPN as present for a short time after EC2 reports it deleted, and refuses to delete the association until it no longer does.

## References

- AWS Blog: [Introducing AWS Site-to-Site VPN Private IP VPNs](https://aws.amazon.com/blogs/networking-and-content-delivery/introducing-aws-site-to-site-vpn-private-ip-vpns/)
- AWS Documentation: [AWS Site-to-Site VPN - Getting Started](https://docs.aws.amazon.com/vpn/latest/s2svpn/SetUpVPNConnections.html)

## Security

See [CONTRIBUTING](CONTRIBUTING.md#security-issue-notifications) for more information.

## License

This library is licensed under the MIT-0 License. See the LICENSE file.
