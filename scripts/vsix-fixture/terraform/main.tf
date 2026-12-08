terraform {
  required_version = ">= 1.6.0, < 2.0.0"
  required_providers {
    azurerm = {
      source  = "hashicorp/azurerm"
      version = "~> 4.0"
    }
  }
}

provider "azurerm" {
  features {}
  subscription_id = var.subscription_id
}

variable "subscription_id" {
  type        = string
  description = "Explicit subscription for disposable acceptance-test resources."
}

variable "name" {
  type        = string
  description = "Unique lowercase alphanumeric prefix (also used for the globally unique ACR name)."
  validation {
    condition     = can(regex("^[a-z][a-z0-9]{4,19}$", var.name))
    error_message = "Use 5-20 lowercase alphanumeric characters, starting with a letter."
  }
}

variable "location" {
  type        = string
  default     = "eastus"
  description = "Azure region; VM availability and quota vary."
}

variable "vm_size" {
  type        = string
  default     = "Standard_D2s_v5"
  description = "Single test-node VM size; choose one supported by your region and policies."
}

variable "create_acr" {
  type        = bool
  default     = true
  description = "Create a Basic ACR and grant the cluster's kubelet identity AcrPull."
}

resource "azurerm_resource_group" "test" {
  name     = "${var.name}-vsix-test"
  location = var.location
  tags = {
    purpose = "vsix-acceptance"
  }
}

resource "azurerm_kubernetes_cluster" "test" {
  name                = "${var.name}-aks"
  location            = azurerm_resource_group.test.location
  resource_group_name = azurerm_resource_group.test.name
  dns_prefix          = "${var.name}-aks"
  sku_tier            = "Free"

  default_node_pool {
    name       = "system"
    node_count = 1
    vm_size    = var.vm_size
  }

  identity {
    type = "SystemAssigned"
  }

  network_profile {
    network_plugin      = "azure"
    network_plugin_mode = "overlay"
    load_balancer_sku   = "standard"
  }

  tags = azurerm_resource_group.test.tags
}

resource "azurerm_container_registry" "test" {
  count               = var.create_acr ? 1 : 0
  name                = "${var.name}acr"
  resource_group_name = azurerm_resource_group.test.name
  location            = azurerm_resource_group.test.location
  sku                 = "Basic"
  admin_enabled       = false
  tags                = azurerm_resource_group.test.tags
}

resource "azurerm_role_assignment" "pull" {
  count                            = var.create_acr ? 1 : 0
  scope                            = azurerm_container_registry.test[0].id
  role_definition_name             = "AcrPull"
  principal_id                     = azurerm_kubernetes_cluster.test.kubelet_identity[0].object_id
  skip_service_principal_aad_check = true
}

output "subscription_id" {
  value = var.subscription_id
}

output "resource_group_name" {
  value = azurerm_resource_group.test.name
}

output "aks_cluster_name" {
  value = azurerm_kubernetes_cluster.test.name
}

output "aks_cluster_id" {
  value = azurerm_kubernetes_cluster.test.id
}

output "acr_name" {
  value = var.create_acr ? azurerm_container_registry.test[0].name : null
}

output "acr_login_server" {
  value = var.create_acr ? azurerm_container_registry.test[0].login_server : null
}
