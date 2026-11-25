# Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
# SPDX-License-Identifier: MIT-0

# --- root/validation.tf ---
# Cross-variable addressing checks. Terraform has no cidrcontains() function, so
# containment is derived from cidrhost(): cidrhost("<ip>/<len>", 0) returns the
# network address of <ip> at prefix length <len>, which makes
#   ip_in_cidr(ip, cidr)  <=>  cidrhost("${ip}/${len(cidr)}", 0) == cidrhost(cidr, 0)
#   overlap(a, b)         <=>  both networks are equal at the shorter of the two prefix lengths
# The results feed the lifecycle preconditions on the Transit Gateway and the
# Customer gateway in main.tf.

locals {
  rfc1918 = ["10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16"]

  # Every CIDR that must stay disjoint from the others.
  addressing_blocks = merge(
    { for name, vpc in local.spoke_vpcs : name => vpc.cidr_block },
    { for i, cidr in var.tgw_cidr_blocks : "tgw_cidr_blocks[${i}]" => cidr },
    { for i, cidr in var.on_premises_cidrs : "on_premises_cidrs[${i}]" => cidr },
  )

  block_names = sort(keys(local.addressing_blocks))

  # Unordered pairs (by index, i < j) of the blocks above that overlap.
  overlapping_pairs = [
    for pair in setproduct(range(length(local.block_names)), range(length(local.block_names))) :
    "${local.block_names[pair[0]]} (${local.addressing_blocks[local.block_names[pair[0]]]}) overlaps ${local.block_names[pair[1]]} (${local.addressing_blocks[local.block_names[pair[1]]]})"
    if pair[0] < pair[1] && (
      cidrhost("${cidrhost(local.addressing_blocks[local.block_names[pair[0]]], 0)}/${min(split("/", local.addressing_blocks[local.block_names[pair[0]]])[1], split("/", local.addressing_blocks[local.block_names[pair[1]]])[1])}", 0)
      == cidrhost("${cidrhost(local.addressing_blocks[local.block_names[pair[1]]], 0)}/${min(split("/", local.addressing_blocks[local.block_names[pair[0]]])[1], split("/", local.addressing_blocks[local.block_names[pair[1]]])[1])}", 0)
    )
  ]

  # Blocks outside the private (RFC 1918) address space.
  non_rfc1918_blocks = [
    for name, cidr in local.addressing_blocks : "${name} (${cidr})"
    if !anytrue([
      for private in local.rfc1918 :
      tonumber(split("/", cidr)[1]) >= tonumber(split("/", private)[1])
      && cidrhost("${cidrhost(cidr, 0)}/${split("/", private)[1]}", 0) == cidrhost(private, 0)
    ])
  ]

  # Which of the blocks contain the Customer gateway address.
  cgw_in_block = {
    for name, cidr in local.addressing_blocks :
    name => cidrhost("${var.customer_gateway_ip}/${split("/", cidr)[1]}", 0) == cidrhost(cidr, 0)
  }
  cgw_in_on_premises = anytrue([for name, inside in local.cgw_in_block : inside if startswith(name, "on_premises_cidrs")])
  cgw_in_aws_blocks  = [for name, inside in local.cgw_in_block : name if inside && !startswith(name, "on_premises_cidrs")]
}
