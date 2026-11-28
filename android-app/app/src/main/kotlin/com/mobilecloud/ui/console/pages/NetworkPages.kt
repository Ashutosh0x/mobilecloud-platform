package com.mobilecloud.ui.console.pages

import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.foundation.layout.Column
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.mobilecloud.console.ConsoleStore
import com.mobilecloud.ui.console.BtnKind
import com.mobilecloud.ui.console.CButton
import com.mobilecloud.ui.console.CEmpty
import com.mobilecloud.ui.console.CField
import com.mobilecloud.ui.console.CPanel
import com.mobilecloud.ui.console.ConfirmDialog
import com.mobilecloud.ui.console.PageHead
import com.mobilecloud.ui.console.action
import com.mobilecloud.ui.console.jobj
import com.mobilecloud.ui.theme.Aurora
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.launch
import org.json.JSONArray
import org.json.JSONObject

@Composable
private fun usePack(store: ConsoleStore): Triple<JSONObject?, String?, () -> Unit> {
    val scope = rememberCoroutineScope()
    var pack by remember { mutableStateOf<JSONObject?>(null) }
    var error by remember { mutableStateOf<String?>(null) }
    fun load() {
        scope.launch {
            try {
                pack = store.call("ecosystem", null, "GET")
                error = null
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (failure: Exception) {
                error = failure.message
            }
        }
    }
    LaunchedEffect(Unit) { load() }
    return Triple(pack, error, ::load)
}

private fun JSONObject.rows(name: String): JSONArray = optJSONArray(name) ?: JSONArray()

@Composable
fun DnsPage(store: ConsoleStore) {
    val scope = rememberCoroutineScope()
    val (pack, error, reload) = usePack(store)
    var zone by remember { mutableStateOf("") }
    var recordZone by remember { mutableStateOf("") }
    var type by remember { mutableStateOf("A") }
    var name by remember { mutableStateOf("@") }
    var value by remember { mutableStateOf("") }
    var country by remember { mutableStateOf("") }
    var drop by remember { mutableStateOf<Pair<String, String>?>(null) }
    Column(Modifier.verticalScroll(rememberScrollState())) {
        PageHead("DNS", pack?.optString("authority") ?: "Records stay on this server. They are not published.")
        if (error != null) Text(error, color = Aurora.Red, fontSize = 12.sp)
        CPanel(title = "Zone") {
            CField("Zone name", zone, { zone = it }, placeholder = "example.com")
            Spacer(Modifier.height(8.dp))
            CButton("Save zone", enabled = zone.isNotBlank(), onClick = {
                store.action(scope, "Zone stored. It was not published.") {
                    store.call("dns/zones", jobj("name" to zone, "policy" to "geolocation", "ttl" to 300)).also { zone = ""; reload() }
                }
            })
        }
        val zones = pack?.rows("zones")
        if (zones == null || zones.length() == 0) CEmpty("No zones yet.")
        else for (i in 0 until zones.length()) {
            val row = zones.getJSONObject(i)
            CPanel(title = row.optString("name")) {
                Text(row.optString("policy") + " · stored locally", color = Aurora.TextLow, fontSize = 12.sp)
                Spacer(Modifier.height(8.dp))
                CButton("Delete", kind = BtnKind.GHOST, onClick = { drop = "dns/zones/${row.optString("id")}" to "Delete ${row.optString("name")}?" })
            }
        }
        CPanel(title = "Record") {
            CField("Zone id", recordZone, { recordZone = it }, placeholder = "from the saved zone")
            CField("Type", type, { type = it })
            CField("Name", name, { name = it })
            CField("Value", value, { value = it })
            CField("Country", country, { country = it }, placeholder = "IN or blank")
            CButton("Save record", enabled = recordZone.isNotBlank() && value.isNotBlank(), onClick = {
                store.action(scope, "Record stored. It was not published.") {
                    store.call("dns/records", jobj("zoneId" to recordZone, "type" to type, "name" to name, "value" to value, "country" to country)).also { value = ""; reload() }
                }
            })
        }
        val records = pack?.rows("records")
        if (records != null) for (i in 0 until records.length()) {
            val row = records.getJSONObject(i)
            CPanel(title = "${row.optString("type")} ${row.optString("name")}") {
                Text(row.optString("value"), color = Aurora.TextLow, fontSize = 12.sp)
                CButton("Delete", kind = BtnKind.GHOST, onClick = { drop = "dns/records/${row.optString("id")}" to "Delete this record?" })
            }
        }
    }
    drop?.let { (path, title) ->
        ConfirmDialog(title, "This removes the stored row. It does not change public DNS.", onCancel = { drop = null }, onConfirm = {
            drop = null
            store.action(scope, "Removed") { store.call(path, null, "DELETE").also { reload() } }
        })
    }
}

@Composable
fun RegionsPage(store: ConsoleStore) {
    val scope = rememberCoroutineScope()
    val (pack, error, reload) = usePack(store)
    var regionId by remember { mutableStateOf("") }
    var name by remember { mutableStateOf("") }
    var country by remember { mutableStateOf("") }
    var continent by remember { mutableStateOf("") }
    var address by remember { mutableStateOf("") }
    var health by remember { mutableStateOf("") }
    var drop by remember { mutableStateOf<Pair<String, String>?>(null) }
    Column(Modifier.verticalScroll(rememberScrollState())) {
        PageHead("Regions", "A region stays not probed until you probe its health URL.")
        if (error != null) Text(error, color = Aurora.Red, fontSize = 12.sp)
        CPanel(title = "Save a region") {
            CField("Region id", regionId, { regionId = it }, placeholder = "in-mum-1")
            CField("Name", name, { name = it })
            CField("Country", country, { country = it }, placeholder = "IN")
            CField("Continent", continent, { continent = it }, placeholder = "AS, EU, NA, SA, AF, OC, or AN")
            CField("Address", address, { address = it }, placeholder = "192.0.2.10")
            CField("Health URL", health, { health = it })
            CButton("Save", enabled = regionId.isNotBlank() && address.isNotBlank(), onClick = {
                store.action(scope, "Region stored. It has not been probed.") {
                    store.call("pops", jobj("regionId" to regionId, "name" to name, "country" to country, "continent" to continent, "address" to address, "healthUrl" to health)).also { reload() }
                }
            })
        }
        val pops = pack?.rows("pops")
        if (pops == null || pops.length() == 0) CEmpty("No regions stored.")
        else for (i in 0 until pops.length()) {
            val row = pops.getJSONObject(i)
            val healthy = if (row.isNull("healthy")) "not probed" else if (row.optBoolean("healthy")) "healthy" else "unhealthy"
            CPanel(title = row.optString("regionId")) {
                Text("${row.optString("address")} · $healthy", color = Aurora.TextLow, fontSize = 12.sp)
                Spacer(Modifier.height(8.dp))
                CButton("Probe", kind = BtnKind.GHOST, onClick = {
                    store.action(scope, "Probe finished") { store.call("pops/${row.optString("id")}/probe", jobj()).also { reload() } }
                })
                CButton("Delete", kind = BtnKind.GHOST, onClick = { drop = "pops/${row.optString("id")}" to "Delete ${row.optString("regionId")}?" })
            }
        }
    }
    drop?.let { (path, title) ->
        ConfirmDialog(title, "This removes the stored region.", onCancel = { drop = null }, onConfirm = {
            drop = null
            store.action(scope, "Removed") { store.call(path, null, "DELETE").also { reload() } }
        })
    }
}

@Composable
fun CdnPage(store: ConsoleStore) {
    val scope = rememberCoroutineScope()
    val (pack, error, reload) = usePack(store)
    var path by remember { mutableStateOf("") }
    var ttl by remember { mutableStateOf("60") }
    var drop by remember { mutableStateOf<Pair<String, String>?>(null) }
    Column(Modifier.verticalScroll(rememberScrollState())) {
        PageHead("CDN", "Rules are saved here. No edge cache applies them.")
        if (error != null) Text(error, color = Aurora.Red, fontSize = 12.sp)
        CPanel(title = "Rule") {
            CField("Path", path, { path = it }, placeholder = "/assets")
            CField("TTL seconds", ttl, { ttl = it })
            CButton("Save rule", enabled = path.startsWith("/"), onClick = {
                store.action(scope, "Rule saved. Nothing was cached.") {
                    store.call("cache", jobj("path" to path, "ttlSeconds" to (ttl.toIntOrNull() ?: 60))).also { path = ""; reload() }
                }
            })
        }
        val rules = pack?.rows("cache")
        if (rules == null || rules.length() == 0) CEmpty("No cache rules.")
        else for (i in 0 until rules.length()) {
            val row = rules.getJSONObject(i)
            CPanel(title = row.optString("path")) {
                Text("${row.optInt("ttlSeconds")}s · not applied", color = Aurora.TextLow, fontSize = 12.sp)
                CButton("Delete", kind = BtnKind.GHOST, onClick = { drop = "cache/${row.optString("id")}" to "Delete ${row.optString("path")}?" })
            }
        }
    }
    drop?.let { (target, title) ->
        ConfirmDialog(title, "This removes the stored rule.", onCancel = { drop = null }, onConfirm = {
            drop = null
            store.action(scope, "Removed") { store.call(target, null, "DELETE").also { reload() } }
        })
    }
}

@Composable
fun FleetPage(store: ConsoleStore) {
    val scope = rememberCoroutineScope()
    val (pack, error, reload) = usePack(store)
    val fleet = pack?.optJSONObject("fleet")
    Column(Modifier.verticalScroll(rememberScrollState())) {
        PageHead("Fleet", fleet?.optString("earningsDetail") ?: "No contribution is metered, so there is no earnings figure.")
        if (error != null) Text(error, color = Aurora.Red, fontSize = 12.sp)
        val opted = fleet?.optBoolean("optedIn") == true
        CPanel(title = if (opted) "Opted in" else "Opted out") {
            Text("Saving this does not put this phone on a mesh.", color = Aurora.TextLow, fontSize = 12.sp)
            Spacer(Modifier.height(8.dp))
            CButton(if (opted) "Opt out" else "Opt in", onClick = {
                store.action(scope, "Fleet policy saved. No phone was enrolled.") {
                    store.call("fleet", jobj(
                        "optedIn" to !opted,
                        "cpuLimit" to if (fleet == null || fleet.isNull("cpuLimit")) "" else fleet.optInt("cpuLimit"),
                        "bandwidthMb" to if (fleet == null || fleet.isNull("bandwidthMb")) "" else fleet.optInt("bandwidthMb"),
                    )).also { reload() }
                }
            })
        }
        val devices = fleet?.optJSONArray("devices")
        if (devices == null || devices.length() == 0) CEmpty("No device is linked.")
        else for (i in 0 until devices.length()) {
            val row = devices.getJSONObject(i)
            Text("${row.optString("name")} · ${row.optString("platform")} · not serving traffic", color = Aurora.TextMid, fontSize = 12.sp)
        }
    }
}

@Composable
fun FurlPayPage(store: ConsoleStore) {
    val scope = rememberCoroutineScope()
    val (pack, error, reload) = usePack(store)
    val ledger = pack?.optJSONObject("ledger")
    var amount by remember { mutableStateOf("") }
    var currency by remember { mutableStateOf("USD") }
    var memo by remember { mutableStateOf("") }
    var drop by remember { mutableStateOf<Pair<String, String>?>(null) }
    Column(Modifier.verticalScroll(rememberScrollState())) {
        PageHead("FurlPay", ledger?.optString("detail") ?: "Ledger rows are notes. Nothing is settled.")
        if (error != null) Text(error, color = Aurora.Red, fontSize = 12.sp)
        CPanel(title = "Record a note") {
            CField("Amount", amount, { amount = it }, placeholder = "10.00")
            CField("Currency", currency, { currency = it })
            CField("Memo", memo, { memo = it })
            CButton("Record", enabled = amount.isNotBlank() && memo.isNotBlank(), onClick = {
                store.action(scope, "Entry recorded. Nothing was settled.") {
                    store.call("ledger", jobj("direction" to "in", "amount" to amount, "currency" to currency, "memo" to memo)).also { amount = ""; memo = ""; reload() }
                }
            })
        }
        val entries = ledger?.optJSONArray("entries")
        if (entries == null || entries.length() == 0) CEmpty("No recorded total.")
        else for (i in 0 until entries.length()) {
            val row = entries.getJSONObject(i)
            CPanel(title = "${row.optString("direction")} ${row.optString("amount")} ${row.optString("currency")}") {
                Text(row.optString("memo"), color = Aurora.TextLow, fontSize = 12.sp)
                CButton("Delete", kind = BtnKind.GHOST, onClick = { drop = "ledger/${row.optString("id")}" to "Delete this ledger note?" })
            }
        }
    }
    drop?.let { (path, title) ->
        ConfirmDialog(title, "This removes the note. Nothing was settled.", onCancel = { drop = null }, onConfirm = {
            drop = null
            store.action(scope, "Removed") { store.call(path, null, "DELETE").also { reload() } }
        })
    }
}

@Composable
fun CompliancePage(store: ConsoleStore) {
    val scope = rememberCoroutineScope()
    val (pack, error, reload) = usePack(store)
    var region by remember { mutableStateOf("") }
    var regulation by remember { mutableStateOf("") }
    var note by remember { mutableStateOf("") }
    var drop by remember { mutableStateOf<Pair<String, String>?>(null) }
    Column(Modifier.verticalScroll(rememberScrollState())) {
        PageHead("Compliance", "A saved note is a reminder. It is not a certification.")
        if (error != null) Text(error, color = Aurora.Red, fontSize = 12.sp)
        CPanel(title = "Note") {
            CField("Region", region, { region = it })
            CField("Regulation", regulation, { regulation = it })
            CField("Note", note, { note = it })
            CButton("Save note", enabled = region.isNotBlank() && regulation.isNotBlank() && note.isNotBlank(), onClick = {
                store.action(scope, "Note saved. Nothing was certified.") {
                    store.call("compliance", jobj("region" to region, "regulation" to regulation, "note" to note)).also { region = ""; regulation = ""; note = ""; reload() }
                }
            })
        }
        val rules = pack?.rows("compliance")
        if (rules == null || rules.length() == 0) CEmpty("No compliance notes.")
        else for (i in 0 until rules.length()) {
            val row = rules.getJSONObject(i)
            CPanel(title = "${row.optString("region")} · ${row.optString("regulation")}") {
                Text(row.optString("note"), color = Aurora.TextLow, fontSize = 12.sp)
                CButton("Delete", kind = BtnKind.GHOST, onClick = { drop = "compliance/${row.optString("id")}" to "Delete this note?" })
            }
        }
    }
    drop?.let { (path, title) ->
        ConfirmDialog(title, "This removes the reminder.", onCancel = { drop = null }, onConfirm = {
            drop = null
            store.action(scope, "Removed") { store.call(path, null, "DELETE").also { reload() } }
        })
    }
}
