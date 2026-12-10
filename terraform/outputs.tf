# Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
# SPDX-License-Identifier: MIT-0

# --- root/outputs.tf ---

output "dx_gateway_id" {
  description = "AWS Direct Connect gateway ID (if created)."
  value       = var.dxgw_id == "" ? aws_dx_gateway.dxgw[0].id : null
}

output "transit_gateway_id" {
  description = "Transit Gateway ID."
  value       = aws_ec2_transit_gateway.tgw.id
}

output "transit_gateway_route_table_id" {
  description = "ID of the Transit Gateway route table shared by the spoke VPCs and the VPN."
  value       = aws_ec2_transit_gateway_route_table.tgw_rt.id
}

output "customer_gateway_id" {
  description = "Customer Gateway ID."
  value       = aws_customer_gateway.cgw.id
}

output "private_ip_vpn_id" {
  description = "AWS Site-to-Site Private IP VPN ID."
  value       = aws_vpn_connection.private_ip_vpn.id
}

output "private_ip_vpn_preshared_key_arn" {
  description = "ARN of the AWS Secrets Manager secret holding the VPN tunnel pre-shared keys (the keys themselves are never output)."
  value       = aws_vpn_connection.private_ip_vpn.preshared_key_arn
}

output "vpcs" {
  description = "VPC IDs created."
  value       = { for k, v in module.vpcs : k => v.vpc_attributes.id }
}

output "ec2_instances" {
  description = "EC2 instance IDs created, per VPC."
  value       = { for k, v in module.compute : k => v.instances_created }
}

output "ssm_endpoints" {
  description = "SSM VPC endpoint IDs created, per VPC."
  value       = { for k, v in module.vpc_endpoints : k => v.endpoints }
}
