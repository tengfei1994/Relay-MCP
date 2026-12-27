import { randomUUID } from "node:crypto";
import type { KnowledgeStore } from "./store.js";
import type { ManagedProviderKind, ProviderConfigMetadata } from "./provider-registry.js";
import { ProviderCredentialStore } from "./provider-credential-store.js";
import { createManagedProviderRegistry, normalizeProviderEndpoint, ProviderInUseError, ProviderSetupService } from "./provider-setup.js";

type ConnectionRow = {
  id: string; name: string; base_url: string; secret_ref: string; models_json: string; updated_at: string;
};
type NewConnection = { name: string } & ({ baseUrl: string; token: string } | { providerId: string });

/** Only fixed, credential-free messages from this class may be shown to the administrator. */
export class ConnectionError extends Error {}

/** Catalog entries are scoped to a connection. Only a tested selection gets
 * a runtime provider ID, preserving the engine's frozen model/index bindings. */
export class ProviderConnections {
  private readonly credentials: ProviderCredentialStore;
  private readonly setup: ProviderSetupService;
  private readonly registry: ReturnType<typeof createManagedProviderRegistry>;

  constructor(private readonly store: KnowledgeStore) {
    this.credentials = new ProviderCredentialStore(store);
    this.setup = new ProviderSetupService(store);
    this.registry = createManagedProviderRegistry(store);
  }

  private included(id: string) {
    return this.store.db.prepare("SELECT model_id FROM knowledge_provider_models WHERE connection_id=? ORDER BY model_id")
      .pluck().all(id) as string[];
  }

  private metadata(row: ConnectionRow) {
    return { id: row.id, name: row.name, baseUrl: row.base_url, updatedAt: row.updated_at,
      models: JSON.parse(row.models_json) as string[], includedModels: this.included(row.id) };
  }

  summaries() {
    const rows = this.store.db.prepare(`SELECT c.id,c.name,c.base_url AS baseUrl,c.updated_at AS updatedAt,
      EXISTS(SELECT 1 FROM knowledge_provider_models m WHERE m.connection_id=c.id) AS hasModels
      FROM knowledge_provider_connections c ORDER BY c.name`).all() as Array<{
        id:string; name:string; baseUrl:string; updatedAt:string; hasModels:number;
      }>;
    return rows.map(c => ({...c, hasModels: !!c.hasModels}));
  }

  list(view: "catalog" | "selected" = "catalog") {
    const rows = this.store.db.prepare("SELECT * FROM knowledge_provider_connections ORDER BY name").all() as ConnectionRow[];
    return rows.map(row => {
      const c = this.metadata(row);
      if (view === "catalog") return c;
      // Keep missing saved models visible without sending the full remote catalog.
      const available = new Set(c.models);
      return {...c, models:c.includedModels.filter(m => available.has(m))};
    });
  }

  private get(id: string) {
    const row = this.store.db.prepare("SELECT * FROM knowledge_provider_connections WHERE id=?").get(id) as ConnectionRow | undefined;
    if (!row) throw new ConnectionError("Provider connection not found. Reload the page.");
    return row;
  }

  private async token(ref: string) {
    const token = await this.credentials.resolve(ref);
    if (!token) throw new ConnectionError("This provider has no reusable managed token.");
    return token;
  }

  private assertCurrent(row: ConnectionRow) {
    const current = this.get(row.id);
    if (current.name !== row.name || current.secret_ref !== row.secret_ref || current.models_json !== row.models_json || current.base_url !== row.base_url)
      throw new ConnectionError("Provider changed during testing. Reload and try again.");
  }

  private source(id: string) {
    const row = this.store.db.prepare(`SELECT id, base_url, secret_ref FROM knowledge_provider_configs
      WHERE id=? AND connection_id IS NULL AND status<>'disabled' AND token_configured=1 AND secret_ref LIKE 'managed://%'`)
      .get(id) as Pick<ConnectionRow, "id" | "base_url" | "secret_ref"> | undefined;
    if (!row?.base_url || row.base_url !== normalizeProviderEndpoint(row.base_url))
      throw new ConnectionError("This provider cannot be reused. Add a new connection.");
    return row;
  }

  async create(input: NewConnection, actorId: number) {
    const checkName = () => {
      if (this.store.db.prepare("SELECT 1 FROM knowledge_provider_connections WHERE name=?").get(input.name))
        throw new ConnectionError("This provider name is already in use.");
    };
    checkName();
    const source = "providerId" in input ? this.source(input.providerId) : undefined;
    // Never accept an endpoint override when reusing an encrypted credential.
    const details = "token" in input ? { baseUrl: input.baseUrl, token: input.token }
      : { baseUrl: source!.base_url, token: await this.token(source!.secret_ref) };
    const { baseUrl, models } = await this.setup.models(details);
    if (!models.length) throw new ConnectionError("The provider returned no models for this token.");
    return this.store.db.transaction(() => {
      checkName();
      if (source && JSON.stringify(this.source(source.id)) !== JSON.stringify(source))
        throw new ConnectionError("Provider changed during discovery. Reload and try again.");
      const id = randomUUID();
      const secretRef = source?.secret_ref ?? this.credentials.save(details.token);
      this.store.db.prepare(`INSERT INTO knowledge_provider_connections(id,name,base_url,secret_ref,models_json,updated_at)
        VALUES(?,?,?,?,?,?)`).run(id, input.name, baseUrl, secretRef, JSON.stringify(models.map(m => m.id)), new Date().toISOString());
      // Do not rewrite the existing model, endpoint, token, index or consent.
      if (source) {
        this.store.db.prepare("UPDATE knowledge_provider_configs SET connection_id=? WHERE id=?").run(id, source.id);
        this.store.db.prepare(`INSERT INTO knowledge_provider_models(connection_id,model_id,created_at)
          SELECT connection_id,model_id,created_at FROM knowledge_provider_configs WHERE id=?`).run(source.id);
      }
      this.store.audit({ actorId, action: "knowledge.connection.create", entityType: "provider_connection", entityId: id,
        details: { sourceId: source?.id, models: models.length } });
      return this.metadata(this.get(id));
    }).immediate();
  }

  private linked(id: string) {
    return this.registry.list().filter(p => p.connectionId === id);
  }

  addModels(id: string, modelIds: string[], actorId: number) {
    return this.store.db.transaction(() => {
      const row = this.get(id);
      const available = new Set<string>(JSON.parse(row.models_json));
      const selected = [...new Set(modelIds)];
      if (!selected.length || selected.some(model => !available.has(model)))
        throw new ConnectionError("Select models listed by this provider. Refresh the catalog and try again.");
      const insert = this.store.db.prepare(`INSERT INTO knowledge_provider_models(connection_id,model_id,created_at)
        VALUES(?,?,?) ON CONFLICT DO NOTHING`);
      const now = new Date().toISOString();
      const added = selected.filter(model => insert.run(id, model, now).changes);
      if (added.length) this.store.audit({actorId, action:"knowledge.models.add", entityType:"provider_connection", entityId:id,
        details:{ models:added }});
      return this.metadata(row);
    }).immediate();
  }

  removeModel(id: string, modelId: string, actorId: number, bound: ReadonlySet<string>) {
    return this.store.db.transaction(() => {
      this.get(id);
      const records = this.linked(id).filter(p => p.modelId === modelId);
      for (const p of records) {
        try { this.setup.removeRuntime(p.id, actorId, bound); }
        catch (error) {
          if (!(error instanceof ProviderInUseError)) throw error;
          throw new ConnectionError(error.reason === "reindex"
            ? "Complete the pending reindex before removing this model."
            : "This model is in use. Change its engine assignments first.");
        }
      }
      const result = this.store.db.prepare("DELETE FROM knowledge_provider_models WHERE connection_id=? AND model_id=?").run(id, modelId);
      if (!result.changes) throw new ConnectionError("This model was already removed. Reload the page.");
      this.store.audit({actorId, action:"knowledge.models.remove", entityType:"provider_connection", entityId:id, details:{modelId}});
      return { deleted:true };
    }).immediate();
  }

  async edit(id: string, actorId: number, input: {name: string; baseUrl: string; token?: string}) {
    const row = this.get(id);
    const baseUrl = normalizeProviderEndpoint(input.baseUrl);
    if (baseUrl !== row.base_url && !input.token) throw new ConnectionError("Enter a new token for the new Base URL.");
    if (this.store.db.prepare("SELECT 1 FROM knowledge_provider_connections WHERE name=? AND id<>?").get(input.name, id))
      throw new ConnectionError("This provider name is already in use.");
    if (input.token) return this.refresh(id, actorId, input.token, {name:input.name, baseUrl});
    return this.store.db.transaction(() => {
      this.assertCurrent(row);
      this.store.db.prepare("UPDATE knowledge_provider_connections SET name=?,updated_at=? WHERE id=?")
        .run(input.name, new Date().toISOString(), id);
      this.store.audit({actorId, action:"knowledge.connection.rename", entityType:"provider_connection", entityId:id});
      return this.metadata(this.get(id));
    }).immediate();
  }

  async refresh(id: string, actorId: number, replacement?: string, edit?: {name:string; baseUrl:string}) {
    const row = this.get(id);
    const baseUrl = edit?.baseUrl ?? row.base_url;
    const changingEndpoint = baseUrl !== row.base_url;
    const checkEndpoint = () => {
      if (changingEndpoint && (!replacement || this.included(id).length || this.linked(id).length))
        throw new ConnectionError("Remove the provider’s models before changing the Base URL.");
    };
    checkEndpoint();
    // Re-entering the current token is just a catalog refresh. Keep the secret
    // reference (and any user-approved intake settings) in that case.
    const current = changingEndpoint ? undefined : await this.token(row.secret_ref);
    const token = replacement ?? current;
    if (!token) throw new ConnectionError("Enter a new token for the new Base URL.");
    const rotating = token !== current;
    this.assertCurrent(row);
    const { models } = await this.setup.models({ baseUrl, token });
    if (!models.length) throw new ConnectionError("No models returned. The existing catalog was kept.");
    const available = new Set(models.map(m => m.id));
    return this.store.db.transaction(() => {
      this.assertCurrent(row);
      checkEndpoint();
      // Saving a provider must never invoke inference. Check only the catalog
      // returned for this credential, using the current model set under the lock.
      if (rotating && this.linked(id).some(p => p.status !== "disabled" && !available.has(p.modelId)))
        throw new ConnectionError("The new token does not list all enabled models. The original token was kept.");
      const secretRef = rotating ? this.credentials.save(token) : row.secret_ref;
      const now = new Date().toISOString();
      this.store.db.prepare("UPDATE knowledge_provider_connections SET name=?,base_url=?,secret_ref=?,models_json=?,updated_at=? WHERE id=?")
        .run(edit?.name ?? row.name, baseUrl, secretRef, JSON.stringify([...available]), now, id);
      if (rotating) {
        // A catalog response proves nothing about inference with the new token.
        // The intake trigger revokes consent only on an actual credential change.
        this.store.db.prepare(`UPDATE knowledge_provider_configs
          SET secret_ref=?,last_test_at=NULL,last_error_code=NULL,updated_at=? WHERE connection_id=?`).run(secretRef, now, id);
        this.credentials.remove(row.secret_ref);
      }
      this.store.audit({ actorId, action: rotating ? "knowledge.connection.rotate" : "knowledge.connection.refresh",
        entityType: "provider_connection", entityId: id, details: { models: models.length } });
      return this.metadata(this.get(id));
    }).immediate();
  }

  async prepare(id: string, kind: ManagedProviderKind, modelId: string, actorId: number, enableId?: string): Promise<ProviderConfigMetadata> {
    const row = this.get(id);
    const checkIncluded = () => {
      if (!this.store.db.prepare("SELECT 1 FROM knowledge_provider_models WHERE connection_id=? AND model_id=?").get(id, modelId))
        throw new ConnectionError("Add a listed model in Models before assigning it.");
    };
    checkIncluded();
    if (!(JSON.parse(row.models_json) as string[]).includes(modelId)) throw new ConnectionError("Select a model listed by this provider.");
    const existing = () => this.linked(id).find(p => p.kind === kind && p.modelId === modelId);
    const previous = existing();
    if (enableId && (previous?.id !== enableId || previous.status !== "disabled"))
      throw new ConnectionError("Model changed. Reload and try again.");
    if (!enableId && previous?.status === "disabled") throw new ConnectionError("This model is disabled for this purpose.");
    if (previous?.status === "ready" && previous.lastTestAt && !previous.lastErrorCode) return previous;
    const token = await this.token(row.secret_ref);
    this.assertCurrent(row);
    const report = await this.setup.probe({ baseUrl: row.base_url, token, kind, modelId }, previous?.dimensions, previous?.id);
    return this.store.db.transaction(() => {
      this.assertCurrent(row);
      checkIncluded();
      if (JSON.stringify(existing()) !== JSON.stringify(previous))
        throw new ConnectionError("Model changed during testing. Reload and try again.");
      const config = previous ?? this.registry.upsert({
        id: randomUUID(), kind, modelId, provider: row.name, baseUrl: row.base_url,
        secretRef: row.secret_ref, dimensions: report.observedDimensions, actorId,
      }, id);
      if (enableId) {
        this.store.db.prepare("UPDATE knowledge_provider_configs SET disabled_at=NULL WHERE id=?").run(enableId);
        this.store.audit({ actorId, action: "knowledge.provider.enable", entityType: "provider", entityId: enableId });
      }
      return this.registry.markTest(config.id, report, actorId);
    }).immediate();
  }

  remove(id: string, actorId: number) {
    return this.store.db.transaction(() => {
      const row = this.get(id);
      if (this.included(id).length || this.linked(id).length) throw new ConnectionError("Remove the provider’s models first.");
      this.store.db.prepare("DELETE FROM knowledge_provider_connections WHERE id=?").run(id);
      this.credentials.remove(row.secret_ref);
      this.store.audit({ actorId, action: "knowledge.connection.delete", entityType: "provider_connection", entityId: id });
      return { id, deleted: true };
    }).immediate();
  }
}
