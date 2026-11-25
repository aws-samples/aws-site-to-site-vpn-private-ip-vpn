# Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
# SPDX-License-Identifier: MIT-0

# --- root/providers.tf ---

terraform {
  required_version = ">= 1.10"

  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 6.74"
    }
    time = {
      source  = "hashicorp/time"
      version = "~> 0.14"
    }
  }

  # The state file contains sensitive values (for example the VPN tunnel
  # pre-shared key ARNs and every resource ID). For anything beyond a
  # throwaway test, store it in an encrypted, access-controlled remote backend
  # instead of on the operator's disk. Example (uncomment and fill in):
  #
  # backend "s3" {
  #   bucket       = "my-terraform-state-bucket"
  #   key          = "private-ip-vpn/terraform.tfstate"
  #   region       = "eu-west-2"
  #   encrypt      = true
  #   kms_key_id   = "arn:aws:kms:eu-west-2:123456789012:key/00000000-0000-0000-0000-000000000000"
  #   use_lockfile = true
  # }
}

provider "aws" {
  region = var.aws_region
}
