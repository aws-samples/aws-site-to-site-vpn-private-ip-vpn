# Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
# SPDX-License-Identifier: MIT-0

# --- root/variables.tf ---
# Supply your own values in a (gitignored) terraform.tfvars; see terraform.tfvars.example.
# Cross-variable checks (CIDR overlaps, CGW placement, ASN clash) live in validation.tf.

# Project Identifier
variable "identifier" {
  type        = string
  description = "Project identifier. This value will be added to all the resources names."

  default = "private-ip-vpn-example"

  # Restricted to characters valid in every name it is embedded in (IAM names,
  # CloudWatch log group names, Security Group names); at most 40 characters so
  # the composed IAM names stay within 64 characters.
  validation {
    condition     = can(regex("^[A-Za-z0-9._-]{1,40}$", var.identifier))
    error_message = "identifier must be 1-40 characters from [A-Za-z0-9._-]."
  }
}

# AWS REGION
variable "aws_region" {
  type        = string
  description = "AWS Region to spin up the resources."

  default = "us-west-1"

  validation {
    condition     = can(regex("^[a-z]{2}(-gov)?-[a-z]+-\\d$", var.aws_region))
    error_message = "aws_region must look like eu-west-2 or us-gov-west-1."
  }
}

# Direct Connect gateway ID
variable "dxgw_id" {
  type        = string
  description = "ID of the Direct Connect gateway to use for the Private IP VPN connection creation. If no ID is defined, this repository will create one."

  default = ""

  validation {
    condition     = var.dxgw_id == "" || can(regex("^[0-9a-f]{8}-([0-9a-f]{4}-){3}[0-9a-f]{12}$", var.dxgw_id))
    error_message = "dxgw_id must be empty (create a new gateway) or a Direct Connect gateway UUID."
  }
}

# ASNs
variable "asn_numbers" {
  description = "ASNs to configure in the different resources: Direct Connect gateway, Transit Gateway, and Customer gateway (on premises). All three must be different, private ASNs (64512-65534 or 4200000000-4294967294)."
  type = object({
    amazon_side_dxgw = number
    amazon_side_tgw  = number
    customer_side    = number
  })

  default = {
    amazon_side_dxgw = 64531
    amazon_side_tgw  = 64532
    customer_side    = 64533
  }

  validation {
    condition = alltrue([
      for asn in values(var.asn_numbers) :
      (asn >= 64512 && asn <= 65534) || (asn >= 4200000000 && asn <= 4294967294)
    ])
    error_message = "Every ASN must be a private ASN: 64512-65534 or 4200000000-4294967294."
  }

  validation {
    condition     = length(distinct(values(var.asn_numbers))) == 3
    error_message = "The Direct Connect gateway, Transit Gateway and Customer gateway ASNs must all be different."
  }

  validation {
    condition     = alltrue([for asn in values(var.asn_numbers) : floor(asn) == asn])
    error_message = "Every ASN must be a whole number."
  }
}

# Transit Gateway CIDR blocks
variable "tgw_cidr_blocks" {
  type        = list(string)
  description = "Transit Gateway CIDR blocks. The Private IP VPN outside (tunnel) addresses on the AWS side are allocated from here, so it must not overlap the spoke VPCs or the on-premises ranges."

  default = ["10.255.255.0/24"]

  validation {
    condition = length(var.tgw_cidr_blocks) > 0 && alltrue([
      for cidr in var.tgw_cidr_blocks : can(cidrnetmask(cidr)) && try(tonumber(split("/", cidr)[1]) <= 24, false)
    ])
    error_message = "tgw_cidr_blocks must contain at least one IPv4 CIDR with a prefix length of /24 or shorter (Transit Gateway requirement)."
  }
}

# Allowed prefixes
variable "dxgw_allowed_prefixes" {
  type        = list(string)
  description = "Prefixes the Direct Connect gateway announces to on premises over the Transit VIF. Defaults to the Transit Gateway CIDR blocks only: on premises needs to reach the VPN outside addresses over Direct Connect, while the spoke VPC CIDRs are learned over the (encrypted) VPN instead. Set it explicitly only if you understand that any spoke prefix listed here becomes reachable in cleartext over the Direct Connect underlay."

  default  = null
  nullable = true

  validation {
    condition     = var.dxgw_allowed_prefixes == null || alltrue([for cidr in coalesce(var.dxgw_allowed_prefixes, []) : can(cidrnetmask(cidr))])
    error_message = "dxgw_allowed_prefixes must be null (use the Transit Gateway CIDR blocks) or a list of IPv4 CIDRs."
  }
}

# Customer Gateway IP
variable "customer_gateway_ip" {
  type        = string
  description = "IPv4 private address of your Customer gateway (CGW). It must be inside one of the on_premises_cidrs and outside the spoke VPC and Transit Gateway CIDRs."

  default = "10.100.0.1"

  validation {
    condition     = can(cidrnetmask("${var.customer_gateway_ip}/32"))
    error_message = "customer_gateway_ip must be an IPv4 address."
  }
}

# On-premises prefixes
variable "on_premises_cidrs" {
  type        = list(string)
  description = "On-premises IPv4 CIDRs reachable through the VPN. Used to scope the EC2 instance Security Group ingress (ICMP echo-request) and to validate the Customer gateway IP."

  default = ["10.100.0.0/16"]

  validation {
    condition     = length(var.on_premises_cidrs) > 0 && alltrue([for cidr in var.on_premises_cidrs : can(cidrnetmask(cidr))])
    error_message = "on_premises_cidrs must contain at least one IPv4 CIDR."
  }
}
