# Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
# SPDX-License-Identifier: MIT-0

# --- modules/vpc_endpoints/main.tf ---

data "aws_caller_identity" "current" {}

# VPC ENDPOINT POLICY - only principals of this account may use the endpoints,
# so a host routed into the VPC cannot reach the SSM APIs with foreign credentials.
data "aws_iam_policy_document" "endpoint_policy" {
  statement {
    sid       = "AllowThisAccountOnly"
    effect    = "Allow"
    actions   = ["*"]
    resources = ["*"]

    principals {
      type        = "*"
      identifiers = ["*"]
    }

    condition {
      test     = "StringEquals"
      variable = "aws:PrincipalAccount"
      values   = [data.aws_caller_identity.current.account_id]
    }
  }
}

# VPC ENDPOINTS
resource "aws_vpc_endpoint" "endpoint" {
  for_each            = var.endpoints_service_names
  vpc_id              = var.vpc_id
  service_name        = each.value.name
  vpc_endpoint_type   = each.value.type
  subnet_ids          = var.vpc_subnets
  security_group_ids  = [aws_security_group.endpoints_vpc_sg.id]
  private_dns_enabled = each.value.private_dns
  policy              = data.aws_iam_policy_document.endpoint_policy.json

  tags = {
    Name = "${var.vpc_name}-${each.key}-endpoint-${var.identifier}"
  }
}

# VPC ENDPOINTS SECURITY GROUP - HTTPS from the EC2 instances' Security Group only
resource "aws_security_group" "endpoints_vpc_sg" {
  name        = var.endpoints_security_group.name
  description = var.endpoints_security_group.description
  vpc_id      = var.vpc_id

  tags = {
    Name = "${var.vpc_name}-endpoints-security-group-${var.identifier}"
  }
}

resource "aws_vpc_security_group_ingress_rule" "https_from_instances" {
  security_group_id            = aws_security_group.endpoints_vpc_sg.id
  description                  = "HTTPS from the EC2 instances"
  referenced_security_group_id = var.instance_security_group_id
  ip_protocol                  = "tcp"
  from_port                    = 443
  to_port                      = 443
}
