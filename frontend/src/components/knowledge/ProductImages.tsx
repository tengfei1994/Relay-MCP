import { useEffect, useState } from "react";
import { ChevronLeft, ChevronRight, Images } from "lucide-react";
import { api } from "../../api/client";
import { useAuth } from "../../context/AuthContext";
import type { KnowledgeScope } from "../../knowledge/integrated-search";
import { Button, Combobox } from "../ui";
import { modelChoices, selectedModel, type RuntimeModel } from "../../knowledge/provider-models";

export interface Figure {
  imageId: string;
  width: number;
  height: number;
  caption: string;
  sectionPath: string;
  variant: "inline" | "linked";
  vision?: { summary: string; controls: string[]; keywords: string[] };
}

export function ImagePreview({ id, image, admin, onDescribed }: {
  id: string; image: Figure; admin: boolean; onDescribed: (vision: NonNullable<Figure["vision"]>) => void;
}) {
  const [url, setUrl] = useState("");
  const [error, setError] = useState("");
  const { vision } = image;
  const [busy, setBusy] = useState(false);
  const [provider, setProvider] = useState("");
  const [providers, setProviders] = useState<RuntimeModel[]>([]);
  const choices = modelChoices("vision_llm", providers, []);
  useEffect(() => {
    let active = true, objectUrl: string | undefined;
    void api.productImagePreview(id, image.imageId).then(blob => {
      if (active) { objectUrl = URL.createObjectURL(blob); setUrl(objectUrl); }
    }).catch(() => { if (active) setError("This preview is unavailable."); });
    if (admin) void api.knowledgeManagedProviders().then(({providers,visionProviderId}) => {
      if (active) setProvider(visionProviderId ?? "");
      if (active) setProviders(providers.filter((item): item is RuntimeModel =>
        !!item && typeof item === "object" && "kind" in item && item.kind === "vision_llm" &&
        "status" in item && item.status === "ready" && "id" in item && typeof item.id === "string" &&
        "modelId" in item && typeof item.modelId === "string"));
    }).catch(() => { /* Preview remains available independently of provider configuration. */ });
    return () => { active = false; if (objectUrl) URL.revokeObjectURL(objectUrl); };
  }, [id, image.imageId, admin]);

  async function describe() {
    setBusy(true); setError("");
    try { onDescribed((await api.describeProductImage(id, image.imageId, provider)).vision); }
    catch { setError("Image description failed. Check the provider connection and try again."); }
    finally { setBusy(false); }
  }
  return <figure className="mt-3 space-y-3">
    <figcaption className="break-words text-sm text-fg">{image.caption || image.sectionPath || "Product image"}
      <span className="block text-xs text-muted">{image.variant === "linked" ? "Linked image" : "Inline image"} · {image.width} × {image.height}
        {image.caption && image.sectionPath ? " · " + image.sectionPath : ""}</span>
    </figcaption>
    {url ? <img className="mx-auto max-h-96 max-w-full rounded-field object-contain" src={url} alt={image.caption || image.sectionPath || "Product image"} />
      : !error && <p role="status" className="text-sm text-muted">Loading preview…</p>}
    {vision && <div className="space-y-1 text-sm"><strong>AI description</strong><p>{vision.summary}</p>
      <p className="text-xs text-muted">{[...vision.controls, ...vision.keywords].join(" · ")}</p></div>}
    {admin && providers.length > 0 && url && <div className="space-y-2 border-t border-line pt-3">
      <p className="text-xs text-muted">Only send this preview if the selected provider is approved to process its contents.</p>
      <div className="flex flex-wrap items-center gap-2">
        <div className="min-w-0 flex-auto">
          <Combobox label="Vision provider" value={selectedModel(choices, provider)} disabled={busy}
            options={[{ value: "", label: "Choose a vision provider" }, ...choices]}
            onChange={value => setProvider(choices.find(c => c.value === value)?.providerId ?? "")}/>
        </div>
        <Button type="button" variant="ghost" disabled={!choices.some(c => c.providerId === provider && !c.disabled) || busy}
          loading={busy} onClick={() => void describe()}>Send preview for description</Button>
      </div>
    </div>}
    {error && <p role="alert" className="text-sm text-coral">{error}</p>}
  </figure>;
}

export function ProductImages({ id, document, scope }: { id: string; document: Record<string, unknown>; scope: KnowledgeScope }) {
  const { user } = useAuth();
  const [open, setOpen] = useState(false);
  const [images, setImages] = useState<Figure[]>((document.images as Figure[]) ?? []);
  const [index, setIndex] = useState(0);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const total = Number(document.imageCount ?? 0);
  if (!total || !images.length) return null;
  async function next() {
    if (index === images.length - 1) {
      setBusy(true); setError("");
      try {
        const page = await api.productDocumentGlobal(id, scope, images.length);
        const more = (page.document as { images?: Figure[] }).images;
        if (!more?.length) throw new Error();
        setImages(previous => [...previous, ...more]);
      } catch { setError("Unable to load more images. Reopen this document to refresh."); return; }
      finally { setBusy(false); }
    }
    setIndex(index + 1);
  }
  return <details className="ui-glass p-4" onToggle={event => setOpen(event.currentTarget.open)}>
    <summary className="cursor-pointer text-sm font-semibold text-fg"><Images className="mr-2 inline" size={16} />Source images ({total})</summary>
    {open && <>
      <ImagePreview key={images[index].imageId} id={id} image={images[index]} admin={!!user?.isAdmin}
        onDescribed={vision => setImages(previous => previous.map(image =>
          image.imageId === images[index].imageId ? { ...image, vision } : image))}/>
      {total > 1 && <div className="mt-3 flex items-center justify-between gap-3">
        <Button type="button" variant="ghost" disabled={busy || index === 0} onClick={() => setIndex(index - 1)}><ChevronLeft size={15}/>Previous</Button>
        <span className="text-xs text-muted">{index + 1} of {total}</span>
        <Button type="button" variant="ghost" disabled={busy || index + 1 >= total} onClick={() => void next()}>Next<ChevronRight size={15}/></Button>
      </div>}
      {error && <p role="alert" className="text-sm text-coral">{error}</p>}
    </>}
  </details>;
}
