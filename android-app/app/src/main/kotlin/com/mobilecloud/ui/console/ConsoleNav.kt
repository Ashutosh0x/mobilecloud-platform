package com.mobilecloud.ui.console

import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.AccountTree
import androidx.compose.material.icons.filled.Bolt
import androidx.compose.material.icons.filled.CreditCard
import androidx.compose.material.icons.filled.Description
import androidx.compose.material.icons.filled.Dns
import androidx.compose.material.icons.filled.Folder
import androidx.compose.material.icons.filled.GridView
import androidx.compose.material.icons.filled.Group
import androidx.compose.material.icons.filled.Home
import androidx.compose.material.icons.filled.Language
import androidx.compose.material.icons.filled.MonitorHeart
import androidx.compose.material.icons.filled.Notifications
import androidx.compose.material.icons.filled.RocketLaunch
import androidx.compose.material.icons.filled.Security
import androidx.compose.material.icons.filled.Settings
import androidx.compose.material.icons.filled.Shield
import androidx.compose.material.icons.automirrored.filled.ShowChart
import androidx.compose.material.icons.filled.Smartphone
import androidx.compose.material.icons.filled.Speed
import androidx.compose.material.icons.filled.Storage
import androidx.compose.material.icons.filled.Terminal
import androidx.compose.ui.graphics.vector.ImageVector

/** One console page — mirrors a `{ href, label, icon }` entry in the web `GROUPS`. */
data class NavItem(val href: String, val label: String, val icon: ImageVector)

/** A sidebar section — mirrors a `{ label, items }` entry in the web `GROUPS`. */
data class NavGroup(val label: String, val items: List<NavItem>)

/**
 * Console groups, including Network, using the same hrefs as the web sidebar.
 * Routes use the same hrefs so the Android nav matches the web paths 1:1.
 */
val ConsoleGroups: List<NavGroup> = listOf(
    NavGroup(
        "Project",
        listOf(
            NavItem("/", "Overview", Icons.Filled.Home),
            NavItem("/projects", "Projects", Icons.Filled.Folder),
            NavItem("/deployments", "Deployments", Icons.Filled.RocketLaunch),
            NavItem("/builds", "Builds", Icons.Filled.RocketLaunch),
            NavItem("/github", "GitHub", Icons.Filled.AccountTree),
        ),
    ),
    NavGroup(
        "Observe",
        listOf(
            NavItem("/logs", "Logs", Icons.Filled.Description),
            NavItem("/analytics", "Analytics", Icons.AutoMirrored.Filled.ShowChart),
            NavItem("/monitoring", "Monitoring", Icons.Filled.MonitorHeart),
            NavItem("/observability", "Observability", Icons.Filled.MonitorHeart),
            NavItem("/speed", "Speed", Icons.Filled.Speed),
        ),
    ),
    NavGroup(
        "Security",
        listOf(
            NavItem("/notifications", "Notifications", Icons.Filled.Notifications),
            NavItem("/security", "Security", Icons.Filled.Security),
            NavItem("/firewall", "Firewall", Icons.Filled.Shield),
            NavItem("/device", "Link device", Icons.Filled.Security),
            NavItem("/settings", "Settings", Icons.Filled.Settings),
        ),
    ),
    NavGroup(
        "Network",
        listOf(
            NavItem("/dns", "DNS", Icons.Filled.Language),
            NavItem("/regions", "Regions", Icons.Filled.Language),
            NavItem("/cdn", "CDN", Icons.Filled.Storage),
            NavItem("/fleet", "Fleet", Icons.Filled.Smartphone),
            NavItem("/mesh", "Mesh", Icons.Filled.Language),
            NavItem("/chains", "Chains", Icons.Filled.AccountTree),
            NavItem("/reserve", "Reserve", Icons.Filled.Shield),
            NavItem("/furlpay", "FurlPay", Icons.Filled.CreditCard),
            NavItem("/compliance", "Compliance", Icons.Filled.Shield),
        ),
    ),
    NavGroup(
        "Infrastructure",
        listOf(
            NavItem("/domains", "Domains", Icons.Filled.Language),
            NavItem("/storage", "Storage", Icons.Filled.Storage),
            NavItem("/databases", "Databases", Icons.Filled.Dns),
            NavItem("/functions", "Functions", Icons.Filled.Bolt),
            NavItem("/workflows", "Workflows", Icons.Filled.AccountTree),
            NavItem("/shell", "CloudShell", Icons.Filled.GridView),
            NavItem("/node", "Node console", Icons.Filled.Smartphone),
            NavItem("/team", "Team", Icons.Filled.Group),
            NavItem("/billing", "Billing", Icons.Filled.CreditCard),
            NavItem("/trading", "Trading", Icons.AutoMirrored.Filled.ShowChart),
            NavItem("/trading/executions", "Executions", Icons.AutoMirrored.Filled.ShowChart),
        ),
    ),
)

/** Flattened page list for the jump-to / search palette. */
val ConsolePages: List<NavItem> = ConsoleGroups.flatMap { it.items }

/** `G` then a key — the web `GO` shortcut map. */
val GoShortcuts: Map<String, String> = mapOf(
    "o" to "/", "p" to "/projects", "d" to "/deployments", "a" to "/analytics",
    "f" to "/firewall", "l" to "/logs", "s" to "/settings", "b" to "/builds",
    "n" to "/dns", "r" to "/regions", "c" to "/cdn", "m" to "/fleet", "y" to "/furlpay",
)

/** Phone bar: the first three project pages plus DNS. The rest stay under More. */
val MobilePrimary: List<NavItem> = ConsoleGroups.first().items.take(3) + listOf(NavItem("/dns", "DNS", Icons.Filled.Language))

fun navLabel(href: String): String = ConsolePages.firstOrNull { it.href == href }?.label ?: "Console"
