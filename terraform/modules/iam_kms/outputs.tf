# Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
# SPDX-License-Identifier: MIT-0

# --- modules/iam_kms/outputs.tf ---

# The outputs that hand a role or profile to another module depend on the
# role's policy/attachment, so consumers are not created before the role can
# actually do anything (the output expression alone only depends on the role).
output "vpc_flowlog_role" {
  value       = aws_iam_role.vpc_flowlogs_role.arn
  description = "ARN of the role to use in the VPC Flow Logs to create."
  depends_on  = [aws_iam_role_policy.vpc_flowlogs_role_policy]
}

output "ec2_iam_instance_profile" {
  value       = aws_iam_instance_profile.ec2_instance_profile.name
  description = "EC2 instance profile to use in the EC2 instance(s) to create."
  depends_on  = [aws_iam_role_policy_attachment.ssm_managed_instance_core]
}

output "kms_arn" {
  value       = aws_kms_key.log_key.arn
  description = "ARN of the KMS key created."
}

output "flow_log_group_name_prefix" {
  value       = local.flow_log_group_name_prefix
  description = "Name prefix the VPC Flow Logs log groups must use so the role policy and the KMS key policy apply to them."
}

output "log_group_arn_prefix" {
  value       = local.log_group_arn_prefix
  description = "ARN prefix of CloudWatch log groups in this account and Region (up to and including \"log-group:\")."
}

output "flow_log_role_actions" {
  value       = sort(distinct(flatten([for s in data.aws_iam_policy_document.policy_rolepolicy_document.statement : tolist(s.actions)])))
  description = "Actions granted to the VPC Flow Logs role (used by the plan tests)."
}
