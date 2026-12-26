import { randomUUID } from "node:crypto";
import type { KnowledgeStore } from "./store.js";
import type { ManagedProviderKind, ProviderConfigMetadata } from "./provider-registry.js";
import { ProviderCredentialStore } from "./provider-credential-store.js";
import { createManagedProviderRegistry, normalizeProviderEndpoint, ProviderSetupService } from "./provider-setup.js";

type ConnectionRow = {
  id: string; name: string; base_url: string; secret_ref: string; models_json: string; updated_at: string;
};
type NewConnection = { name: string } & ({ baseUrl: string; token: string } | { providerId: string });

/** Only fixed, credential-free messages from this class may be shown to the administrator. */
export class ConnectionError extends Error {}

function metadata(row: ConnectionRow) {
  return { id: row.id, name: row.name, baseUrl: row.base_url, models: JSON.parse(row.models_json) as string[], updatedAt: row.updated_at };
}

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

  list() {
    return (this.store.db.prepare("SELECT * FROM knowledge_provider_connections ORDER BY name").all() as ConnectionRow[]).map(metadata);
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
    if (current.secret_ref !== row.secret_ref || current.models_json !== row.models_json || current.base_url !== row.base_url)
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
      if (source) this.store.db.prepare("UPDATE knowledge_provider_configs SET connection_id=? WHERE id=?").run(id, source.id);
      this.store.audit({ actorId, action: "knowledge.connection.create", entityType: "provider_connection", entityId: id,
        details: { sourceId: source?.id, models: models.length } });
      return metadata(this.get(id));
    }).immediate();
  }

  private linked(id: string) {
    return this.registry.list().filter(p => p.connectionId === id);
  }

  async refresh(id: string, actorId: number, replacement?: string) {
    const row = this.get(id);
    const token = replacement ?? await this.token(row.secret_ref);
    const { models } = await this.setup.models({ baseUrl: row.base_url, token });
    if (!models.length) throw new ConnectionError("No models returned. The existing catalog was kept.");
    const linked = this.linked(id);
    if (replacement) {
      for (const p of linked) {
        if (p.status === "disabled") continue;
        if (!models.some(model => model.id === p.modelId)) throw new ConnectionError("The new token cannot access all configured models.");
        await this.setup.probe({ baseUrl: row.base_url, token, kind: p.kind, modelId: p.modelId }, p.dimensions, p.id);
      }
    }
    return this.store.db.transaction(() => {
      this.assertCurrent(row);
      if (replacement && JSON.stringify(this.linked(id)) !== JSON.stringify(linked))
        throw new ConnectionError("Model selections changed during testing. Reload and try again.");
      const secretRef = replacement ? this.credentials.save(token) : row.secret_ref;
      const now = new Date().toISOString();
      this.store.db.prepare("UPDATE knowledge_provider_connections SET secret_ref=?,models_json=?,updated_at=? WHERE id=?")
        .run(secretRef, JSON.stringify(models.map(m => m.id)), now, id);
      if (replacement) {
        // The existing intake trigger revokes automatic consent on credential changes.
        this.store.db.prepare("UPDATE knowledge_provider_configs SET secret_ref=?,updated_at=? WHERE connection_id=?").run(secretRef, now, id);
        for (const p of linked) if (p.status !== "disabled") this.registry.markTest(p.id, { ok: true }, actorId);
        this.credentials.remove(row.secret_ref);
      }
      this.store.audit({ actorId, action: replacement ? "knowledge.connection.rotate" : "knowledge.connection.refresh",
        entityType: "provider_connection", entityId: id, details: { models: models.length } });
      return metadata(this.get(id));
    }).immediate();
  }

  async prepare(id: string, kind: ManagedProviderKind, modelId: string, actorId: number, enableId?: string): Promise<ProviderConfigMetadata> {
    const row = this.get(id);
    if (!metadata(row).models.includes(modelId)) throw new ConnectionError("Select a model listed by this provider.");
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
      if (this.linked(id).length) throw new ConnectionError("Remove the provider’s configured models first.");
      this.store.db.prepare("DELETE FROM knowledge_provider_connections WHERE id=?").run(id);
      this.credentials.remove(row.secret_ref);
      this.store.audit({ actorId, action: "knowledge.connection.delete", entityType: "provider_connection", entityId: id });
      return { id, deleted: true };
    }).immediate();
  }
}
