# Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
# SPDX-License-Identifier: MIT-0

# --- modules/vpc_endpoints/variables.tf ---

variable "identifier" {
  type        = string
  description = "Project identifier."
}

variable "vpc_name" {
  type        = string
  description = "Name of the VPC where the VPC endpoints are created."
}

variable "vpc_id" {
  type        = string
  description = "ID of the VPC to create the endpoint(s)."
}

variable "vpc_subnets" {
  type        = list(string)
  description = "List of the subnets to place the endpoint(s)."
}

variable "endpoints_security_group" {
  type = object({
    name        = string
    description = string
  })
  description = "Name and description of the Security Group to create for the VPC endpoints."
}

variable "instance_security_group_id" {
  type        = string
  description = "Security Group of the EC2 instances allowed to reach the endpoints over HTTPS."
}

variable "endpoints_service_names" {
  type = map(object({
    name        = string
    type        = string
    private_dns = bool
  }))
  description = "VPC endpoints to create: service name, endpoint type and whether private DNS is enabled."
}
