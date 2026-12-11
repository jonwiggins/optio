package dev.optio.core.ui.log

import androidx.compose.material3.Text
import androidx.compose.runtime.*
import dev.optio.core.model.LocalTranscriptEntry
import dev.optio.core.model.SessionSubagent
import dev.optio.core.network.LocalApiClient
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.serialization.Serializable

@Serializable private data class Children(val agents: List<SessionSubagent>, val backfilling: Boolean = false)
@Serializable private data class ChildHistory(val entries: List<LocalTranscriptEntry>)

@Composable
fun SessionSubagents(path: String, onClose: () -> Unit) {
    val api = LocalApiClient.current
    var agents by remember { mutableStateOf(emptyList<SessionSubagent>()) }
    var message by remember { mutableStateOf<String?>("Loading…") }
    LaunchedEffect(path) {
        while (isActive) {
            try {
                val page = api.get<Children>(path)
                agents = page.agents
                message = if (page.backfilling) "Reading session history…" else null
            } catch (e: CancellationException) { throw e }
              catch (e: Exception) { message = e.localizedMessage }
            delay(4000)
        }
    }
    SubagentInspector(agents, message, onClose) { agent ->
        val rows = remember { mutableStateListOf<LocalTranscriptEntry>() }
        var error by remember { mutableStateOf<String?>(null) }
        LaunchedEffect(path, agent.id) {
            while (isActive) {
                try {
                    val page = api.get<ChildHistory>("$path/${agent.id}", mapOf("after" to (rows.lastOrNull()?.seq?.toInt() ?: 0)))
                    rows.addAll(page.entries)
                    error = null
                    if (page.entries.size == 250) continue
                } catch (e: CancellationException) { throw e }
                  catch (e: Exception) { error = e.localizedMessage }
                delay(4000)
            }
        }
        error?.let { Text(it) }
        AgentLogView(LocalTranscriptLog.entries(rows, agent.id), autoScroll = false)
    }
}
