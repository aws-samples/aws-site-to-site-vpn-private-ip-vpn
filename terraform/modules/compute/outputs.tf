# Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
# SPDX-License-Identifier: MIT-0

# --- modules/compute/outputs.tf ---

output "instances_created" {
  value       = aws_instance.ec2_instance[*].id
  description = "List of instances created."
}

output "security_group_id" {
  value       = aws_security_group.spoke_vpc_sg.id
  description = "ID of the Security Group attached to the instances."
}

output "security_group_rules" {
  value = {
    ingress = aws_security_group.spoke_vpc_sg.ingress
    egress  = aws_security_group.spoke_vpc_sg.egress
  }
  description = "Ingress and egress rules of the instance Security Group as planned."
}
