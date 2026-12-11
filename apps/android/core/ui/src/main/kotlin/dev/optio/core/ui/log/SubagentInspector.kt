package dev.optio.core.ui.log

import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import androidx.compose.ui.Alignment
import androidx.compose.ui.window.Popup
import androidx.compose.ui.window.PopupProperties
import dev.optio.core.model.LocalTranscriptEntry
import dev.optio.core.model.SessionSubagent
import kotlinx.serialization.json.*

@Composable
fun SubagentInspector(
    agents: List<SessionSubagent>,
    message: String?,
    onClose: () -> Unit,
    history: @Composable (SessionSubagent) -> Unit,
) {
    var selected by remember { mutableStateOf<String?>(null) }
    var menu by remember { mutableStateOf(false) }
    val agent = agents.find { it.id == selected } ?: agents.firstOrNull()
    Popup(alignment = Alignment.CenterEnd, onDismissRequest = onClose, properties = PopupProperties(focusable = true)) {
        Surface(modifier = Modifier.widthIn(max = 440.dp).fillMaxHeight(), tonalElevation = 3.dp) {
            Column(Modifier.fillMaxWidth().fillMaxHeight().padding(16.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
                    Text("Subagents", style = MaterialTheme.typography.titleLarge)
                    TextButton(onClick = onClose) { Text("Done") }
                }
                if (agent != null) {
                    Box {
                        TextButton(onClick = { menu = true }) { Text(agent.name) }
                        DropdownMenu(expanded = menu, onDismissRequest = { menu = false }) {
                            agents.forEach { a -> DropdownMenuItem(text = { Text(a.name) }, onClick = { selected = a.id; menu = false }) }
                        }
                    }
                    Text("${agent.runtime.raw} · ${agent.status.raw} · ${agent.toolCalls.toInt()} tool calls")
                    agent.parentId?.let { id -> Text("Parent: ${agents.find { it.id == id }?.name ?: id}") }
                    val u = agent.usage as? JsonObject
                    if (u != null) {
                        Text("${u["model"]?.jsonPrimitive?.contentOrNull ?: "Model unavailable"} · ${u["turns"]} API calls")
                        Text("${u["inputTokens"]} input · ${u["outputTokens"]} output")
                        Text("${u["cacheReadTokens"]} cache read · ${u["cacheWriteTokens"]} cache write")
                        Text(u["costUsd"]?.jsonPrimitive?.doubleOrNull?.let { "Estimated cost $%.4f".format(it) } ?: "Estimated cost unavailable")
                    } else Text("Usage unavailable")
                    HorizontalDivider()
                    key(agent.id) { history(agent) }
                } else Text(message ?: "No subagents recorded")
            }
        }
    }
}

@Composable
fun SubagentHistory(entries: List<LocalTranscriptEntry>) {
    LazyColumn(verticalArrangement = Arrangement.spacedBy(12.dp)) {
        items(entries, key = { it.seq }) { entry ->
            Column {
                Text(entry.toolName ?: entry.kind.raw.replace('_', ' '), style = MaterialTheme.typography.labelSmall)
                SelectionContainer { Text(entry.text) }
                entry.detail?.let { detail ->
                    var open by remember { mutableStateOf(false) }
                    TextButton(onClick = { open = !open }) { Text(if (open) "Hide input" else "Show input") }
                    if (open) SelectionContainer { Text(detail) }
                }
            }
        }
    }
}
