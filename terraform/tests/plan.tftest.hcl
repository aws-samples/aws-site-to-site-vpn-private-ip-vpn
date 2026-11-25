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
    error_message = "Pre-shared keys must be stored in AWS Secrets Manager."
  }

  assert {
    condition = alltrue([
      aws_vpn_connection.private_ip_vpn.tunnel1_ike_versions == toset(["ikev2"]),
      aws_vpn_connection.private_ip_vpn.tunnel1_phase1_encryption_algorithms == toset(["AES256-GCM-16"]),
      aws_vpn_connection.private_ip_vpn.tunnel1_phase1_integrity_algorithms == toset(["SHA2-384"]),
      aws_vpn_connection.private_ip_vpn.tunnel1_phase1_dh_group_numbers == toset([20, 21]),
      aws_vpn_connection.private_ip_vpn.tunnel1_phase2_encryption_algorithms == toset(["AES256-GCM-16"]),
      aws_vpn_connection.private_ip_vpn.tunnel1_phase2_integrity_algorithms == toset(["SHA2-384"]),
      aws_vpn_connection.private_ip_vpn.tunnel1_phase2_dh_group_numbers == toset([20, 21]),
      aws_vpn_connection.private_ip_vpn.tunnel1_startup_action == "start",
    ])
    error_message = "Tunnel 1 must pin IKEv2, AES256-GCM-16, SHA2-384 and DH groups 20/21 in both phases, and startup_action start."
  }

  assert {
    condition = alltrue([
      aws_vpn_connection.private_ip_vpn.tunnel2_ike_versions == toset(["ikev2"]),
      aws_vpn_connection.private_ip_vpn.tunnel2_phase1_encryption_algorithms == toset(["AES256-GCM-16"]),
      aws_vpn_connection.private_ip_vpn.tunnel2_phase1_integrity_algorithms == toset(["SHA2-384"]),
      aws_vpn_connection.private_ip_vpn.tunnel2_phase1_dh_group_numbers == toset([20, 21]),
      aws_vpn_connection.private_ip_vpn.tunnel2_phase2_encryption_algorithms == toset(["AES256-GCM-16"]),
      aws_vpn_connection.private_ip_vpn.tunnel2_phase2_integrity_algorithms == toset(["SHA2-384"]),
      aws_vpn_connection.private_ip_vpn.tunnel2_phase2_dh_group_numbers == toset([20, 21]),
      aws_vpn_connection.private_ip_vpn.tunnel2_startup_action == "start",
    ])
    error_message = "Tunnel 2 must pin IKEv2, AES256-GCM-16, SHA2-384 and DH groups 20/21 in both phases, and startup_action start."
  }

  # Security Groups are asserted on the planned module resources (exported by
  # modules/compute), not on the local they are built from.
  assert {
    condition = alltrue(flatten([
      for vpc in module.compute : [
        for rule in vpc.security_group_rules.ingress : [
          for cidr in rule.cidr_blocks : cidr != "0.0.0.0/0"
        ]
      ]
    ]))
    error_message = "No planned instance Security Group ingress rule may use 0.0.0.0/0."
  }

  assert {
    condition = alltrue([
      for vpc in module.compute : length(vpc.security_group_rules.ingress) == 1 && alltrue([
        for rule in vpc.security_group_rules.ingress :
        rule.protocol == "icmp" && rule.from_port == 8 && rule.to_port == -1
        && toset(rule.cidr_blocks) == toset(concat(local.spoke_cidrs, var.on_premises_cidrs))
      ])
    ])
    error_message = "Each planned instance Security Group must allow only ICMP echo-request from the spoke and on-premises CIDRs."
  }

  assert {
    condition     = length(module.compute) == length(local.spoke_vpcs) && alltrue([for vpc in module.compute : length(vpc.instances_created) == 2])
    error_message = "Each spoke must plan two instances (one per Availability Zone, parity with the CDK variant)."
  }

  # Route table membership: exactly one association and one propagation per
  # spoke plus one for the VPN; nothing for the Direct Connect gateway attachment.
  assert {
    condition = alltrue([
      toset(keys(aws_ec2_transit_gateway_route_table_association.spoke_tgw_association)) == toset(keys(local.spoke_vpcs)),
      toset(keys(aws_ec2_transit_gateway_route_table_propagation.spoke_tgw_propagation)) == toset(keys(local.spoke_vpcs)),
      aws_ec2_transit_gateway_route_table_association.vpn_tgw_association != null,
      aws_ec2_transit_gateway_route_table_propagation.vpn_tgw_propagation != null,
    ])
    error_message = "The route table must hold exactly length(spokes) + 1 associations and propagations (spokes and VPN only)."
  }

  assert {
    condition     = length(aws_cloudwatch_log_group.flow_logs) == length(local.spoke_vpcs) && alltrue([for lg in aws_cloudwatch_log_group.flow_logs : lg.retention_in_days == 7])
    error_message = "One 7-day flow-log group per spoke VPC is expected."
  }

  # OD-25: a role that can create log groups lets the VPC Flow Logs service
  # recreate them (unencrypted, no retention) after terraform destroy.
  assert {
    condition     = !contains(module.iam_kms.flow_log_role_actions, "logs:CreateLogGroup")
    error_message = "The VPC Flow Logs role must not be allowed logs:CreateLogGroup."
  }

  assert {
    condition     = module.iam_kms.flow_log_role_actions == sort(["logs:CreateLogStream", "logs:DescribeLogGroups", "logs:DescribeLogStreams", "logs:PutLogEvents"])
    error_message = "The VPC Flow Logs role must be granted exactly CreateLogStream, PutLogEvents, DescribeLogStreams and DescribeLogGroups."
  }

  # OD-26: the destroy-time wait between the VPN and the Direct Connect association.
  assert {
    condition     = time_sleep.vpn_deleted.destroy_duration == "90s" && time_sleep.vpn_deleted.create_duration == null
    error_message = "time_sleep.vpn_deleted must be planned with destroy_duration = 90s and no create wait."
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

run "rejects_identifier_with_invalid_characters" {
  command = plan

  variables {
    identifier = "bad+name"
  }

  expect_failures = [
    var.identifier,
  ]
}

run "rejects_fractional_asn" {
  command = plan

  variables {
    asn_numbers = {
      amazon_side_dxgw = 64531
      amazon_side_tgw  = 64532.5
      customer_side    = 64533
    }
  }

  expect_failures = [
    var.asn_numbers,
  ]
}

# ---------- Direct Connect allowed prefixes must not reopen the cleartext path ----------
run "rejects_dxgw_prefix_overlapping_spoke" {
  command = plan

  variables {
    dxgw_allowed_prefixes = ["10.0.0.0/8"]
  }

  expect_failures = [
    aws_dx_gateway_association.dxgw_tgw_association,
  ]
}

run "rejects_dxgw_prefixes_not_covering_tgw_cidr" {
  command = plan

  variables {
    dxgw_allowed_prefixes = ["10.255.255.128/25"]
  }

  expect_failures = [
    aws_dx_gateway_association.dxgw_tgw_association,
  ]
}

run "rejects_non_rfc1918_dxgw_prefix" {
  command = plan

  variables {
    dxgw_allowed_prefixes = ["10.255.255.0/24", "8.0.0.0/8"]
  }

  expect_failures = [
    aws_dx_gateway_association.dxgw_tgw_association,
  ]
}

run "accepts_dxgw_supernet_of_tgw_cidr" {
  command = plan

  variables {
    dxgw_allowed_prefixes = ["10.255.0.0/16"]
  }

  assert {
    condition     = toset(aws_dx_gateway_association.dxgw_tgw_association.allowed_prefixes) == toset(["10.255.0.0/16"])
    error_message = "A supernet of the Transit Gateway CIDR that avoids the spokes must be accepted."
  }
}
