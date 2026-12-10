# Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
# SPDX-License-Identifier: MIT-0

# --- root/locals.tf ---

locals {
  dxgw_id = var.dxgw_id == "" ? aws_dx_gateway.dxgw[0].id : var.dxgw_id

  # Prefixes announced to on premises over Direct Connect. Only the Transit
  # Gateway CIDR (the VPN outside addresses) by default: the spoke VPC CIDRs
  # must be learned over the VPN so that spoke traffic never takes the
  # cleartext Direct Connect path.
  dxgw_allowed_prefixes = coalesce(var.dxgw_allowed_prefixes, var.tgw_cidr_blocks)

  # Two Availability Zones per spoke with one instance each (parity with the
  # CDK variant's maxAzs: 2).
  spoke_vpcs = {
    spoke-vpc-a = {
      cidr_block      = "10.0.0.0/24"
      private_subnets = ["10.0.0.0/26", "10.0.0.64/26", "10.0.0.128/26"]
      tgw_subnets     = ["10.0.0.192/28", "10.0.0.208/28", "10.0.0.224/28"]
      number_azs      = 2
      instance_type   = "t3.micro"
      flow_log_config = {
        retention_in_days = 7
      }
    }
    spoke-vpc-b = {
      cidr_block      = "10.0.1.0/24"
      private_subnets = ["10.0.1.0/26", "10.0.1.64/26", "10.0.1.128/26"]
      tgw_subnets     = ["10.0.1.192/28", "10.0.1.208/28", "10.0.1.224/28"]
      number_azs      = 2
      instance_type   = "t3.micro"
      flow_log_config = {
        retention_in_days = 7
      }
    }
  }

  spoke_cidrs = [for vpc in values(local.spoke_vpcs) : vpc.cidr_block]

  # Security Group for the EC2 instances. The instances are only reachable
  # through the Transit Gateway (no IGW, NAT or public IP), so ingress is
  # limited to the networks that can actually reach them: the spoke VPCs and
  # the on-premises prefixes behind the VPN. ICMP echo-request is enough for
  # the connectivity test; nothing in this sample listens on TCP.
  security_groups = {
    instance = {
      name        = "instance_sg"
      description = "Security Group used in the EC2 instances"
      ingress = {
        icmp_echo_request = {
          description = "ICMP echo-request from the spoke VPCs and on premises"
          from        = 8
          to          = -1
          protocol    = "icmp"
          cidr_blocks = concat(local.spoke_cidrs, var.on_premises_cidrs)
        }
      }
      egress = {
        any = {
          description = "Any traffic"
          from        = 0
          to          = 0
          protocol    = "-1"
          cidr_blocks = ["0.0.0.0/0"]
        }
      }
    }
    # The VPC endpoints only accept HTTPS from the instance Security Group;
    # the rule is built inside modules/vpc_endpoints.
    endpoints = {
      name        = "endpoints_sg"
      description = "Security Group for the SSM VPC endpoints"
    }
  }

  # Service names are partition-aware (cn.com.amazonaws.<region>.ssm in aws-cn).
  endpoint_service_names = {
    ssm = {
      name        = "${data.aws_partition.current.reverse_dns_prefix}.${var.aws_region}.ssm"
      type        = "Interface"
      private_dns = true
    }
    ssmmessages = {
      name        = "${data.aws_partition.current.reverse_dns_prefix}.${var.aws_region}.ssmmessages"
      type        = "Interface"
      private_dns = true
    }
    ec2messages = {
      name        = "${data.aws_partition.current.reverse_dns_prefix}.${var.aws_region}.ec2messages"
      type        = "Interface"
      private_dns = true
    }
  }
}
