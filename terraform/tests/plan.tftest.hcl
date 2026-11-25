# Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
# SPDX-License-Identifier: MIT-0

# --- tests/plan.tftest.hcl ---
# Plan-only checks that run without AWS credentials (terraform test).

mock_provider "aws" {
  mock_data "aws_availability_zones" {
    defaults = {
      names    = ["eu-west-2a", "eu-west-2b", "eu-west-2c"]
      zone_ids = ["euw2-az1", "euw2-az2", "euw2-az3"]
    }
  }

  mock_data "aws_caller_identity" {
    defaults = {
      account_id = "123456789012"
    }
  }

  mock_data "aws_partition" {
    defaults = {
      partition          = "aws"
      reverse_dns_prefix = "com.amazonaws"
    }
  }

  mock_data "aws_region" {
    defaults = {
      region = "eu-west-2"
    }
  }

  # The mock returns a random string for computed attributes; policy JSON must parse.
  mock_data "aws_iam_policy_document" {
    defaults = {
      json = "{\"Version\":\"2012-10-17\",\"Statement\":[]}"
    }
  }
}

# ---------- Default inputs must plan and keep the hardening decisions ----------
run "defaults" {
  command = plan

  assert {
    condition     = aws_ec2_transit_gateway.tgw.default_route_table_association == "disable" && aws_ec2_transit_gateway.tgw.default_route_table_propagation == "disable"
    error_message = "Transit Gateway default route table association/propagation must be disabled."
  }

  assert {
    condition     = toset(aws_dx_gateway_association.dxgw_tgw_association.allowed_prefixes) == toset(var.tgw_cidr_blocks)
    error_message = "The Direct Connect gateway must announce the Transit Gateway CIDR only."
  }

  assert {
    condition     = aws_vpn_connection.private_ip_vpn.outside_ip_address_type == "PrivateIpv4"
    error_message = "The VPN must be a Private IP VPN."
  }

  assert {
    condition     = aws_vpn_connection.private_ip_vpn.preshared_key_storage == "SecretsManager"
    error_message = "Pre-shared keys must be stored in AWS Secrets Manager, not in state."
  }

  assert {
    condition = alltrue([
      aws_vpn_connection.private_ip_vpn.tunnel1_ike_versions == toset(["ikev2"]),
      aws_vpn_connection.private_ip_vpn.tunnel2_ike_versions == toset(["ikev2"]),
      aws_vpn_connection.private_ip_vpn.tunnel1_phase1_encryption_algorithms == toset(["AES256-GCM-16"]),
      aws_vpn_connection.private_ip_vpn.tunnel1_phase2_encryption_algorithms == toset(["AES256-GCM-16"]),
      aws_vpn_connection.private_ip_vpn.tunnel2_phase1_encryption_algorithms == toset(["AES256-GCM-16"]),
      aws_vpn_connection.private_ip_vpn.tunnel2_phase2_encryption_algorithms == toset(["AES256-GCM-16"]),
      aws_vpn_connection.private_ip_vpn.tunnel1_phase1_integrity_algorithms == toset(["SHA2-384"]),
      aws_vpn_connection.private_ip_vpn.tunnel2_phase2_integrity_algorithms == toset(["SHA2-384"]),
      aws_vpn_connection.private_ip_vpn.tunnel1_phase1_dh_group_numbers == toset([20, 21]),
      aws_vpn_connection.private_ip_vpn.tunnel2_phase2_dh_group_numbers == toset([20, 21]),
      aws_vpn_connection.private_ip_vpn.tunnel1_startup_action == "start",
      aws_vpn_connection.private_ip_vpn.tunnel2_startup_action == "start",
    ])
    error_message = "Both tunnels must pin IKEv2, AES256-GCM-16, SHA2-384, DH groups 20/21 and startup_action start."
  }

  assert {
    condition = alltrue(flatten([
      for rule in values(local.security_groups.instance.ingress) : [
        for cidr in rule.cidr_blocks : cidr != "0.0.0.0/0"
      ]
    ]))
    error_message = "No instance Security Group ingress rule may use 0.0.0.0/0."
  }

  assert {
    condition     = alltrue([for rule in values(local.security_groups.instance.ingress) : rule.protocol == "icmp" && rule.from == 8])
    error_message = "Instance Security Group ingress must be ICMP echo-request only."
  }

  assert {
    condition     = length(aws_cloudwatch_log_group.flow_logs) == length(local.spoke_vpcs) && alltrue([for lg in aws_cloudwatch_log_group.flow_logs : lg.retention_in_days == 7])
    error_message = "One 7-day flow-log group per spoke VPC is expected."
  }
}

# ---------- Addressing checks must reject the pre-remediation defaults ----------
run "rejects_overlapping_tgw_cidr_and_cgw_inside_spoke" {
  command = plan

  variables {
    tgw_cidr_blocks     = ["10.0.0.0/24"]
    customer_gateway_ip = "10.0.0.1"
    on_premises_cidrs   = ["10.0.0.0/8"]
  }

  expect_failures = [
    aws_ec2_transit_gateway.tgw,
    aws_customer_gateway.cgw,
  ]
}

run "rejects_cgw_outside_on_premises" {
  command = plan

  variables {
    customer_gateway_ip = "10.200.0.1"
  }

  expect_failures = [
    aws_customer_gateway.cgw,
  ]
}

run "rejects_non_rfc1918_on_premises" {
  command = plan

  variables {
    on_premises_cidrs   = ["8.8.8.0/24"]
    customer_gateway_ip = "8.8.8.1"
  }

  expect_failures = [
    aws_ec2_transit_gateway.tgw,
  ]
}

run "rejects_duplicate_asns" {
  command = plan

  variables {
    asn_numbers = {
      amazon_side_dxgw = 64531
      amazon_side_tgw  = 64531
      customer_side    = 64533
    }
  }

  expect_failures = [
    var.asn_numbers,
  ]
}

run "rejects_long_identifier" {
  command = plan

  variables {
    identifier = "this-identifier-is-far-too-long-for-the-iam-names"
  }

  expect_failures = [
    var.identifier,
  ]
}
