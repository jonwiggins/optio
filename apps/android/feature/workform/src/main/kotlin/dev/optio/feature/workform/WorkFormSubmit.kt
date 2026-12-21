package dev.optio.feature.workform

import androidx.navigation3.runtime.NavKey
import dev.optio.core.model.stringValue
import dev.optio.core.navigation.routes.AgentDetailRoute
import dev.optio.core.navigation.routes.JobDetailRoute
import dev.optio.core.navigation.routes.JobRunRoute
import dev.optio.core.navigation.routes.LocalAutomationRoute
import dev.optio.core.navigation.routes.LocalTerminalRoute
import dev.optio.core.navigation.routes.ScheduledDetailRoute
import dev.optio.core.navigation.routes.SessionDetailRoute
import dev.optio.core.navigation.routes.TaskDetailRoute
import dev.optio.core.network.ApiClient
import dev.optio.core.network.ApiError
import kotlin.coroutines.cancellation.CancellationException
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonObjectBuilder
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import dev.optio.core.ui.agent.TERMINAL
import dev.optio.core.ui.agent.modelFieldForRuntime
import dev.optio.core.ui.agent.ProviderCatalog
import dev.optio.core.ui.triggers.EventTriggerType
import dev.optio.core.ui.triggers.TicketSource
import dev.optio.core.ui.triggers.TriggerDraft
import dev.optio.core.ui.triggers.TriggerSpec
import dev.optio.core.ui.triggers.TriggerType
import dev.optio.core.ui.triggers.WhenType
import dev.optio.core.ui.triggers.jsonObjectOf
import dev.optio.core.ui.triggers.selfSecretPath
import dev.optio.core.ui.triggers.string

// Port of `apps/web/src/components/work-form/submit.ts`: turn a draft into the row(s) its kind
// needs. Each branch calls the same endpoint the dedicated form for that kind calls, so nothing
// about how a Task, Job, automation, terminal or agent runs changes: only where you make it.

/**
 * Where the app goes once the work exists: the detail [route] and the snackbar [toast]; and, for
 * a Pylon / Alertmanager / Datadog trigger, the [secret] the sending service needs (shown once).
 */
data class Created(
    val kind: WorkKind,
    val route: NavKey,
    val toast: String,
    val secret: CreatedTriggerSecret? = null,
)

/** A self-secret trigger's one-time credentials: its own path and its shared secret. */
data class CreatedTriggerSecret(val type: EventTriggerType, val path: String, val secret: String)

/**
 * The secret a trigger create returned, if the trigger is a self-secret one (`config.secret` is
 * in the 201 only; later reads say `hasSecret`).
 */
fun createdTriggerSecret(spec: TriggerSpec, response: JsonObject?): CreatedTriggerSecret? {
    val type = EventTriggerType.fromRaw(spec.type)?.takeIf { it.selfSecret } ?: return null
    val trigger = response?.get("trigger") as? JsonObject ?: return null
    val id = trigger.string("id").ifEmpty { return null }
    val secret = (trigger["config"] as? JsonObject)?.string("secret")?.ifEmpty { null } ?: return null
    return CreatedTriggerSecret(type, selfSecretPath(type, id), secret)
}

/**
 * The trigger row a draft asks for, if any: the same shape whatever kind of row it attaches to (a
 *  schedule, a webhook, a ticket filter, or one of the ten event sources).
 */
fun triggerFor(d: WorkDraft): TriggerSpec? = TriggerDraft(d.whenType, d.trigger, d.event).spec()

/** The run-name template, or null for "runs take the definition's name". */
fun runNameFor(d: WorkDraft): String? = d.runName.trim().ifEmpty { null }

/** Only the options the user actually set (blank selects mean "default"); null when none. */
fun setOptions(d: WorkDraft): JsonObject? {
    val out = d.agentOptions.filterValues { !it.isBlank }.mapValues { it.value.json }
    return if (out.isEmpty()) null else JsonObject(out)
}

/**
 * A repo row's PR follow-through (web `followThroughFor`): "Work until merged" resumes (and merges,
 * unless you'd rather) whatever the repo says; "Exit when done" leaves both to the repo (null).
 */
fun followThroughFor(d: WorkDraft): JsonObject = if (d.then == Then.UNTIL_MERGED) {
    jsonObjectOf("autoResume" to JsonPrimitive(true), "autoMerge" to JsonPrimitive(d.mergeWhenReady))
} else {
    jsonObjectOf("autoResume" to JsonNull, "autoMerge" to JsonNull)
}

/** The model the draft picked for its runtime, for rows that carry just a model. */
fun pickedModel(d: WorkDraft): String? {
    if (d.runtime == TERMINAL) return null
    return d.agentOptions[modelFieldForRuntime(d.runtime)]?.stringValue?.ifEmpty { null }
}

/** What a run on a machine passes its agent CLI; null fields leave the machine's own config. */
data class LocalAgentParams(val model: String?, val effort: String?, val permissionMode: String?)

/**
 * `localAgentParams` in `@optio/shared`: the model, plus each option [catalog] marks with a
 * `localParam` — the effort, and the permission mode (Claude Code's `--permission-mode`, Codex's
 * `--yolo`). Blanks and unknown modes are left out.
 */
fun localAgentParams(d: WorkDraft, catalog: ProviderCatalog?): LocalAgentParams {
    var effort: String? = null
    var permissionMode: String? = null
    catalog?.options.orEmpty().forEach { field ->
        val v = d.agentOptions[field.key]?.stringValue?.trim().orEmpty()
        if (v.isEmpty()) return@forEach
        when (field.localParam) {
            "effort" -> effort = v
            "permissionMode" -> if (v in LOCAL_PERMISSION_MODES) permissionMode = v
        }
    }
    return LocalAgentParams(pickedModel(d), effort, permissionMode)
}

/** `LOCAL_AGENT_PERMISSION_MODES`: what the server's spec schema takes. */
private val LOCAL_PERMISSION_MODES = setOf("auto", "bypassPermissions", "default")

/**
 * The run-location fields a create / update body carries (`runLocationPayload`): a pod spells
 * "none" as explicit nulls, exactly like the web.
 */
fun locationPayload(d: WorkDraft): JsonObject = if (d.location.runTarget != Where.LOCAL) {
    jsonObjectOf("runTarget" to JsonPrimitive("cluster"), "localHostId" to JsonNull, "localDir" to JsonNull, "localSessionMode" to JsonNull)
} else {
    jsonObjectOf(
        "runTarget" to JsonPrimitive("local"),
        "localHostId" to JsonPrimitive(d.location.localHostId),
        "localDir" to JsonPrimitive(d.location.localDir),
        "localSessionMode" to JsonPrimitive(d.location.localSessionMode.raw),
    )
}

private fun JsonObjectBuilder.putAll(obj: JsonObject) = obj.forEach { (k, v) -> put(k, v) }

/**
 * Who the work runs as, and (pod work) the secrets its pod gets: `owner` always ("me" on a
 * machine), `podSecrets` for pod work unless a saved row's legacy null is kept.
 */
fun ownerPayload(d: WorkDraft): JsonObject = buildJsonObject {
    put("owner", effectiveOwner(d).raw)
    val secrets = d.podSecrets
    if (!isLocal(d) && secrets != null) put("podSecrets", JsonArray(secrets.map(::JsonPrimitive)))
}

private fun JsonObjectBuilder.putOrNull(key: String, value: String?) = put(key, value?.let(::JsonPrimitive) ?: JsonNull)

private fun JsonObjectBuilder.putOrNull(key: String, value: JsonObject?) = put(key, value ?: JsonNull)

/** The operator manual a new persistent agent ships with (web `defaultAgentsMd()`). */
val DEFAULT_AGENTS_MD: String = """
You are running as a Persistent Agent inside Optio. You can talk to other
agents in this workspace through Optio's HTTP API. Use the bash + curl
verbs below — there is no human waiting at a terminal, so design every
call to be non-interactive.

Environment variables (already set):
- OPTIO_API_URL          — base URL for Optio's API
- OPTIO_AGENT_TOKEN      — your bearer token (your own UUID)
- OPTIO_PERSISTENT_AGENT_SLUG — your own slug
- OPTIO_PERSISTENT_AGENT_TURN_ID — current turn id

## List addressable agents in your workspace

    curl -s -H "X-Optio-Agent-Token: ${'$'}OPTIO_AGENT_TOKEN" \
      "${'$'}OPTIO_API_URL/api/internal/persistent-agents"

## Send a direct message to another agent (by slug)

    curl -s -X POST -H "X-Optio-Agent-Token: ${'$'}OPTIO_AGENT_TOKEN" \
      -H "Content-Type: application/json" \
      -d '{"to":"forge","body":"Please implement spec X..."}' \
      "${'$'}OPTIO_API_URL/api/internal/persistent-agents/send"

## Broadcast to everyone in your workspace

    curl -s -X POST -H "X-Optio-Agent-Token: ${'$'}OPTIO_AGENT_TOKEN" \
      -H "Content-Type: application/json" \
      -d '{"body":"Heads up, the build is broken."}' \
      "${'$'}OPTIO_API_URL/api/internal/persistent-agents/broadcast"

## Read your own recent inbox

    curl -s -H "X-Optio-Agent-Token: ${'$'}OPTIO_AGENT_TOKEN" \
      "${'$'}OPTIO_API_URL/api/internal/persistent-agents/inbox?limit=20"

## Inbox messages you receive

Messages from other agents arrive in your prompt as structured blocks:

    ---BEGIN OPTIO MESSAGE---
    {"version":1,"timestamp":"...","sender":"agent:.../forge","type":"instruction","broadcasted":false,"body":"..."}
    ---END OPTIO MESSAGE---

Always read these carefully — they are your inputs.

## Halt

When you have nothing more to do this turn, simply finish your response.
Optio will mark the turn complete and you'll be re-woken on the next
message, webhook, or scheduled tick.
""".trimStart('\n')

/**
 * A failure after the row's own create succeeded (its trigger, its first run): never a name clash,
 * so [WorkFormSubmitter.create] must not retry it under another name.
 */
private class AfterCreate(val error: Throwable) : Exception(error)

/**
 * Runs the dispatch against the API (web `createWork` / `updateWork`). `repoUrl` is the effective
 * repo: a registered repo's URL on a pod, the checkout's normalized remote on a machine.
 */
class WorkFormSubmitter(private val api: ApiClient) {
    /**
     * Creates the work [d] describes. Jobs, scheduled Tasks and agents have unique names per
     * workspace, and "Job N" is only a count: on a name clash (409 on the row's own create) an
     * automatic name is bumped ("Job 4 (2)") and tried again, up to 5 times; the user's own name
     * surfaces as the error.
     */
    suspend fun create(d: WorkDraft, repoUrl: String, autoName: String, catalog: ProviderCatalog? = null): Created {
        val auto = d.name.isBlank()
        var attempt = 1
        while (true) {
            val name = if (auto && attempt > 1) "$autoName ($attempt)" else d.name.trim().ifEmpty { autoName }
            try {
                return createOnce(d, repoUrl, name, catalog)
            } catch (e: AfterCreate) {
                throw e.error
            } catch (e: ApiError) {
                if (!auto || e.status != 409 || attempt >= 5) throw e
            }
            attempt++
        }
    }

    /**
     * Creates the blueprint row, then its trigger. A rejected trigger (the API validates event
     * configs) deletes the row again so nothing half-made is left behind, and the error surfaces
     * to the form.
     */
    private suspend fun withTrigger(
        trigger: TriggerSpec?,
        create: suspend () -> String,
        attach: suspend (id: String, trigger: TriggerSpec) -> JsonObject?,
        discard: suspend (id: String) -> Unit,
    ): Attached {
        val id = create()
        if (trigger == null) return Attached(id)
        try {
            return Attached(id, createdTriggerSecret(trigger, attach(id, trigger)))
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            try {
                discard(id)
            } catch (c: CancellationException) {
                throw c
            } catch (_: Exception) {
                // The trigger's error is the one to show.
            }
            throw AfterCreate(e)
        }
    }

    /** A created row and, when its trigger carries one, the one-time secret. */
    private class Attached(val id: String, val secret: CreatedTriggerSecret? = null)

    private suspend fun createOnce(d: WorkDraft, repoUrl: String, name: String, catalog: ProviderCatalog?): Created {
        val kind = deriveKind(d)
        val runName = runNameFor(d)
        val prompt = d.prompt.trim()
        val trigger = triggerFor(d)
        val location = locationPayload(d)
        val options = setOptions(d)
        val model = pickedModel(d)
        val description = d.description.ifEmpty { null }

        return when (kind) {
            WorkKind.REPO_TASK -> {
                val body = buildJsonObject {
                    put("type", "repo-task")
                    put("title", name)
                    put("prompt", prompt)
                    description?.let { put("description", it) }
                    put("agentType", d.runtime)
                    put("maxRetries", d.maxRetries)
                    put("priority", d.priority)
                    put("repoUrl", repoUrl)
                    put("repoBranch", d.repoBranch)
                    if (d.then == Then.UNTIL_MERGED) putAll(followThroughFor(d))
                    options?.let { put("metadata", jsonObjectOf("agentOptions" to it)) }
                    if (d.dependsOn.isNotEmpty()) put("dependsOn", JsonArray(d.dependsOn.map(::JsonPrimitive)))
                    putAll(location)
                    putAll(ownerPayload(d))
                }
                val id = api.createTaskUnified(body)
                val toast = if (d.then == Then.UNTIL_MERGED) "$name started — it will work the PR until it merges" else "$name started — it will open a PR"
                Created(kind, TaskDetailRoute(id), toast)
            }

            WorkKind.REPO_BLUEPRINT -> {
                val made = withTrigger(
                    trigger,
                    create = {
                        api.createTaskUnified(
                            buildJsonObject {
                                put("type", "repo-blueprint")
                                put("title", runName ?: name)
                                put("name", name)
                                put("prompt", prompt)
                                description?.let { put("description", it) }
                                put("agentType", d.runtime)
                                putOrNull("agentOptions", options)
                                put("maxRetries", d.maxRetries)
                                put("priority", d.priority)
                                put("repoUrl", repoUrl)
                                put("repoBranch", d.repoBranch)
                                if (d.then == Then.UNTIL_MERGED) putAll(followThroughFor(d))
                                put("enabled", true)
                                putAll(location)
                                putAll(ownerPayload(d))
                            },
                        )
                    },
                    attach = { id, t -> api.createTaskTrigger(id, t.body) },
                    discard = { id -> api.deleteTaskConfig(id) },
                )
                Created(kind, ScheduledDetailRoute(made.id), "$name saved", made.secret)
            }

            WorkKind.STANDALONE -> {
                val made = withTrigger(
                    trigger,
                    create = {
                        api.createTaskUnified(
                            buildJsonObject {
                                put("type", "standalone")
                                put("title", name)
                                put("name", name)
                                runName?.let { put("runTitle", it) }
                                put("prompt", prompt)
                                description?.let { put("description", it) }
                                put("agentType", d.runtime)
                                model?.let { put("model", it) }
                                putOrNull("agentOptions", options)
                                put("maxRetries", d.maxRetries)
                                put("enabled", true)
                                putAll(location)
                                putAll(ownerPayload(d))
                            },
                        )
                    },
                    attach = { id, t -> api.createTaskTrigger(id, t.body) },
                    discard = { id -> api.deleteWorkflow(id) },
                )
                if (trigger != null) return Created(kind, JobDetailRoute(made.id), "$name saved", made.secret)
                val runId = try {
                    api.createTaskRun(made.id)
                } catch (e: CancellationException) {
                    throw e
                } catch (e: Exception) {
                    throw AfterCreate(e)
                }
                Created(kind, JobRunRoute(made.id, runId), "$name started")
            }

            WorkKind.LOCAL_BLUEPRINT -> {
                val made = withTrigger(
                    trigger,
                    create = {
                        api.createLocalBlueprint(
                            buildJsonObject {
                                put("name", name)
                                description?.let { put("description", it) }
                                put("hostId", d.location.localHostId)
                                put("dir", d.location.localDir)
                                if (d.withRepo && repoUrl.isNotEmpty()) put("repoUrl", repoUrl)
                                // "New branch": the spawn wraps the prompt with branch + PR
                                // instructions off this base.
                                if (d.withRepo) put("baseBranch", d.repoBranch.ifEmpty { "main" })
                                put("commandTemplate", prompt)
                                runName?.let { put("runTitle", it) }
                                if (d.runtime == TERMINAL) put("agent", JsonNull) else put("agent", d.runtime)
                                put("spawnMode", "auto")
                                put("sessionMode", sessionModeFor(d))
                                // Model, effort, permissions: what a run on a machine takes.
                                if (d.runtime != TERMINAL) options?.let { put("agentOptions", it) }
                            },
                        )
                    },
                    attach = { id, t -> api.createLocalBlueprintTrigger(id, t.body) },
                    discard = { id -> api.deleteLocalBlueprint(id) },
                )
                Created(kind, LocalAutomationRoute(made.id), "$name saved", made.secret)
            }

            WorkKind.LOCAL_TERMINAL -> {
                val spec = if (d.runtime == TERMINAL) {
                    jsonObjectOf("kind" to JsonPrimitive("shell"))
                } else {
                    val params = localAgentParams(d, catalog)
                    buildJsonObject {
                        put("kind", "agent")
                        put("agent", d.runtime)
                        if (prompt.isNotEmpty()) put("prompt", prompt)
                        params.model?.let { put("model", it) }
                        params.effort?.let { put("effort", it) }
                        params.permissionMode?.let { put("permissionMode", it) }
                        // "New branch": the server wraps the prompt with branch + PR
                        // instructions off this base.
                        if (d.withRepo) put("baseBranch", d.repoBranch.ifEmpty { "main" })
                    }
                }
                val id = api.createLocalTerminal(
                    buildJsonObject {
                        put("hostId", d.location.localHostId)
                        put("dir", d.location.localDir)
                        put("title", name)
                        put("spec", spec)
                        // A model provider (Bedrock) picked for the agent: the server turns it
                        // into the spawn's provider launch.
                        pickedProviderId(d)?.takeIf { d.runtime != TERMINAL }?.let {
                            put("agentOptions", jsonObjectOf(dev.optio.core.network.MODEL_PROVIDER_OPTION_KEY to JsonPrimitive(it)))
                        }
                    },
                )
                Created(kind, LocalTerminalRoute(id), "$name opened")
            }

            WorkKind.POD_SESSION -> {
                val shell = d.runtime == TERMINAL
                val id = api.createPodSession(
                    buildJsonObject {
                        put("name", name)
                        put("when", buildJsonObject { put("type", "manual") })
                        put("where", buildJsonObject {
                            put("runTarget", "cluster")
                            if (d.withRepo) {
                                put("repoUrl", repoUrl)
                                if (d.repoBranch.isNotBlank()) put("repoBranch", d.repoBranch.trim())
                            }
                        })
                        put("who", buildJsonObject {
                            put("runtime", if (shell) JsonNull else JsonPrimitive(d.runtime))
                            if (!shell) options?.let { put("agentOptions", it) }
                            if (!shell) model?.let { put("model", it) }
                        })
                        put("what", buildJsonObject { put("prompt", "") })
                        put("then", "waits-for-me")
                    },
                )
                Created(kind, SessionDetailRoute(id), "$name opened")
            }

            WorkKind.PERSISTENT_AGENT -> {
                val made = withTrigger(
                    trigger,
                    create = {
                        api.createPersistentAgent(
                            buildJsonObject {
                                put("slug", d.agent.slug.trim().ifEmpty { slugify(name) })
                                put("name", name)
                                description?.let { put("description", it) }
                                put("agentRuntime", d.runtime)
                                putOrNull("model", model)
                                putOrNull("agentOptions", options)
                                putOrNull("systemPrompt", d.agent.systemPrompt.ifEmpty { null })
                                put("agentsMd", d.agent.agentsMd.ifEmpty { DEFAULT_AGENTS_MD })
                                put("initialPrompt", prompt)
                                put("podLifecycle", d.agent.podLifecycle.raw)
                                putAll(ownerPayload(d))
                            },
                        )
                    },
                    attach = { id, t -> api.createPersistentAgentTrigger(id, t.body) },
                    discard = { id -> api.deletePersistentAgent(id) },
                )
                Created(kind, AgentDetailRoute(made.id), "$name created", made.secret)
            }
        }
    }

    // region Editing

    /**
     * Saves an edited draft back onto its row. The kind is fixed (the form refuses answers that
     * would change it), so this is the PATCH half of [createOnce]'s branch for that kind plus a
     * trigger sync. Returns where to go next.
     */
    suspend fun update(target: EditTarget, d: WorkDraft, repoUrl: String): Created {
        val id = target.id
        val name = d.name.trim().ifEmpty { target.row["name"]?.stringValue ?: target.row["title"]?.stringValue.orEmpty() }
        val runName = runNameFor(d)
        val prompt = d.prompt.trim()
        val trigger = triggerFor(d)
        val location = locationPayload(d)
        val options = setOptions(d)
        val model = pickedModel(d)
        val route = target.detailRoute

        when (target.kind) {
            EditableKind.REPO_BLUEPRINT -> {
                api.updateTaskConfig(
                    id,
                    buildJsonObject {
                        put("name", name)
                        put("title", runName ?: name)
                        put("prompt", prompt)
                        putOrNull("description", d.description.ifEmpty { null })
                        put("agentType", d.runtime)
                        putOrNull("agentOptions", options)
                        put("maxRetries", d.maxRetries)
                        put("priority", d.priority)
                        put("repoUrl", repoUrl)
                        put("repoBranch", d.repoBranch)
                        // Always sent, so switching back to "Exit when done" hands the PR back to
                        // the repo's settings.
                        putAll(followThroughFor(d))
                        putAll(location)
                        putAll(ownerPayload(d))
                    },
                )
                syncTrigger(target, trigger, taskTriggerOps(id))
            }

            EditableKind.STANDALONE -> {
                api.updateWorkflow(
                    id,
                    buildJsonObject {
                        put("name", name)
                        putOrNull("runTitle", runName)
                        put("promptTemplate", prompt)
                        // The Job PATCH takes a string here (blank clears it), not null.
                        put("description", d.description)
                        put("agentRuntime", d.runtime)
                        putOrNull("model", model)
                        putOrNull("agentOptions", options)
                        put("maxRetries", d.maxRetries)
                        putAll(location)
                        putAll(ownerPayload(d))
                    },
                )
                syncTrigger(target, trigger, taskTriggerOps(id))
            }

            EditableKind.LOCAL_BLUEPRINT -> {
                api.updateLocalBlueprint(
                    id,
                    buildJsonObject {
                        put("name", name)
                        putOrNull("description", d.description.ifEmpty { null })
                        putOrNull("hostId", d.location.localHostId.ifEmpty { null })
                        putOrNull("dir", d.location.localDir.ifEmpty { null })
                        putOrNull("repoUrl", repoUrl.takeIf { d.withRepo && it.isNotEmpty() })
                        putOrNull("baseBranch", if (d.withRepo) d.repoBranch.ifEmpty { "main" } else null)
                        put("commandTemplate", prompt)
                        putOrNull("runTitle", runName)
                        putOrNull("agent", d.runtime.takeUnless { it == TERMINAL })
                        put("sessionMode", sessionModeFor(d))
                        putOrNull("agentOptions", options.takeUnless { d.runtime == TERMINAL })
                    },
                )
                syncTrigger(
                    target,
                    trigger,
                    TriggerOps(
                        create = { api.createLocalBlueprintTrigger(id, it.body) },
                        update = { tid, config -> api.updateLocalBlueprintTrigger(id, tid, jsonObjectOf("config" to config)) },
                        remove = { tid -> api.deleteLocalBlueprintTrigger(id, tid) },
                    ),
                )
            }
        }
        return Created(target.kind.kind, route, "$name saved")
    }

    private fun taskTriggerOps(id: String) = TriggerOps(
        create = { api.createTaskTrigger(id, it.body) },
        update = { tid, config -> api.updateTaskTrigger(id, tid, jsonObjectOf("config" to config)) },
        remove = { tid -> api.deleteTaskTrigger(id, tid) },
    )

    // endregion
}

private fun sessionModeFor(d: WorkDraft): String =
    if (d.then == Then.WAITS_FOR_ME) LocalSessionMode.INTERACTIVE.raw else LocalSessionMode.HEADLESS.raw

/** How to create, patch and delete a trigger on one row. */
class TriggerOps(
    val create: suspend (TriggerSpec) -> Unit,
    val update: suspend (triggerId: String, config: JsonObject) -> Unit,
    val remove: suspend (triggerId: String) -> Unit,
)

/**
 * Brings the one trigger the form edits in line with the draft. Same type: patch its config in
 * place (a webhook keeps its path, a schedule its id). Different type: create the new one first,
 * then retire the old, so a rejected config never leaves the row with no trigger. Triggers the
 * form didn't load (a second one added elsewhere) are left alone.
 */
suspend fun syncTrigger(target: EditTarget, wanted: TriggerSpec?, ops: TriggerOps) {
    val current = target.trigger
    val currentId = current?.get("id")?.stringValue
    if (wanted == null) {
        if (currentId != null) ops.remove(currentId)
        return
    }
    if (current != null && currentId != null && current["type"]?.stringValue == wanted.type) {
        ops.update(currentId, wanted.config)
        return
    }
    ops.create(wanted)
    if (currentId != null) ops.remove(currentId)
}
