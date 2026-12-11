package dev.optio.feature.local.terminal

import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.*
import dev.optio.core.model.LocalTranscriptEntry
import dev.optio.core.model.SessionSubagent
import dev.optio.core.network.LocalApiClient
import dev.optio.core.ui.log.SubagentHistory
import dev.optio.core.ui.log.SubagentInspector
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.serialization.Serializable

@Serializable private data class Children(val agents: List<SessionSubagent>, val backfilling: Boolean)
@Serializable private data class ChildHistory(val entries: List<LocalTranscriptEntry>)

@Composable
internal fun LocalSubagentButton(terminalId: String) {
    var open by remember(terminalId) { mutableStateOf(false) }
    TextButton(onClick = { open = true }) { Text("Subagents") }
    if (!open) return
    val api = LocalApiClient.current
    var agents by remember { mutableStateOf(emptyList<SessionSubagent>()) }
    var message by remember { mutableStateOf<String?>("Loading…") }
    LaunchedEffect(terminalId) {
        while (isActive) {
            try {
                val page = api.get<Children>("/api/local/terminals/$terminalId/subagents")
                agents = page.agents
                message = if (page.backfilling) "Reading session history…" else null
            } catch (e: CancellationException) { throw e }
              catch (e: Exception) { message = e.localizedMessage }
            delay(4000)
        }
    }
    SubagentInspector(agents, message, { open = false }) { agent ->
        val rows = remember { mutableStateListOf<LocalTranscriptEntry>() }
        var error by remember { mutableStateOf<String?>(null) }
        LaunchedEffect(terminalId, agent.id) {
            while (isActive) {
                try {
                    val page = api.get<ChildHistory>("/api/local/terminals/$terminalId/subagents/${agent.id}", mapOf("after" to (rows.lastOrNull()?.seq?.toInt() ?: 0)))
                    rows.addAll(page.entries)
                    error = null
                    if (page.entries.size == 250) continue
                } catch (e: CancellationException) { throw e }
                  catch (e: Exception) { error = e.localizedMessage }
                delay(4000)
            }
        }
        error?.let { Text(it) }
        SubagentHistory(rows)
    }
}
