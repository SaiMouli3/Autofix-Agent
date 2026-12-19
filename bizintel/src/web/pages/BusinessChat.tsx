import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { ArrowUp, ExternalLink } from "lucide-react";
import { Link } from "react-router-dom";
import { api, errorMessage } from "@/lib/api";
import { Button } from "@/components/ui/Button";
import { Select } from "@/components/ui/Field";
import { PageBody, PageHeader } from "@/components/ui/Page";

type Reply = { answer: string; model: string | null; sources: { url: string; title: string }[] };
type Turn = { question: string; requestedModel: string; reply: Reply };

const MODEL_INFO: Record<string, { name: string; listRate: string }> = {
  "gpt-6-luna": { name: "GPT-6 Luna", listRate: "$0.10 input / $0.50 output" },
  "claude-haiku-5.5": { name: "Claude Haiku 5.5", listRate: "$0.10 input / $0.50 output" },
  "gpt-6.1-terra": { name: "GPT-6.1 Terra", listRate: "$1.00 input / $5.00 output" },
};

export default function BusinessChat() {
  const catalog = useQuery({
    queryKey: ["business-chat-models"],
    queryFn: () => api.get<{ configured: boolean; models: string[] }>("/business-chat/models"),
  });
  const [preferred, setPreferred] = useState("");
  const [draft, setDraft] = useState("");
  const [turns, setTurns] = useState<Turn[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const models = catalog.data?.models ?? [];
  const model = models.includes(preferred) ? preferred : models[0];
  const configured = Boolean(catalog.data?.configured);
  const modelInfo = model ? MODEL_INFO[model] : undefined;

  async function send() {
    const question = draft.trim();
    if (!question || !model || !configured || busy) return;
    setBusy(true);
    setError("");
    try {
      const reply = await api.post<Reply>("/business-chat", {
        message: question,
        model,
        history: turns.slice(-2).map(({ question, reply }) => ({
          question,
          answer: Array.from(reply.answer).slice(0, 1600).join(""),
        })),
      });
      setTurns((previous) => [...previous, { question, requestedModel: model, reply }]);
      setDraft("");
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <PageBody>
      <PageHeader title="Business Chat" subtitle="Find companies to approach and get help planning the first conversation." />
      <div className="mx-auto max-w-3xl space-y-4 rounded-lg border border-border bg-surface p-4 sm:p-6">
        <div className="flex flex-wrap items-end justify-between gap-3 border-b border-border pb-4">
          <div className="w-full max-w-xs">
            <label className="t-label" htmlFor="business-chat-model">Model</label>
            <Select id="business-chat-model" value={model ?? ""} disabled={!configured || busy}
              onChange={(event) => setPreferred(event.target.value)}>
              {!models.length && <option value="">Loading models…</option>}
              {models.map((id, index) => (
                <option key={id} value={id}>{MODEL_INFO[id]?.name ?? id}{index === 0 ? " (default)" : ""}</option>
              ))}
            </Select>
            {modelInfo && <p className="t-meta mt-1">{modelInfo.listRate} per million tokens. Web-search charges may apply.</p>}
          </div>
          {turns.length > 0 && (
            <Button variant="ghost" size="sm" disabled={busy} onClick={() => { setTurns([]); setDraft(""); setError(""); }}>
              Clear chat
            </Button>
          )}
        </div>
        {catalog.isError && (
          <p role="alert" className="text-sm text-danger">
            Could not load chat settings. <button className="underline" onClick={() => void catalog.refetch()}>Try again</button>
          </p>
        )}
        {catalog.data && !configured && (
          <p className="text-sm text-fg-2">Chat needs a configured Experiential Labs key. <Link className="link" to="/data-sources">View Data Sources</Link></p>
        )}
        {turns.length === 0 && (
          <p className="text-sm text-fg-2">Ask directly. For example, “Which mid-sized manufacturers near Houston might use a freight partner?”</p>
        )}
        <div role="log" aria-label="Conversation" aria-live="polite" className="space-y-4">
          {turns.map(({ question, reply, requestedModel }, index) => (
            <div key={index} className="space-y-2 break-words">
              <p className="ml-auto w-fit max-w-full whitespace-pre-wrap rounded-lg bg-primary-subtle px-3 py-2 text-sm text-fg">
                <span className="sr-only">You. </span>{question}
              </p>
              <div className="rounded-lg border border-border p-3 sm:p-4">
                {reply.model && (
                  <p className="t-meta mb-2">{MODEL_INFO[reply.model]?.name ?? reply.model}{reply.model !== requestedModel ? " (fallback)" : ""}</p>
                )}
                <p className="whitespace-pre-wrap text-sm leading-relaxed">{reply.answer}</p>
                {reply.sources.length > 0 && (
                  <ul aria-label="Sources" className="mt-3 space-y-1 border-t border-border pt-2 text-sm">
                    {reply.sources.map((source) => (
                      <li key={source.url}>
                        <a className="link inline-flex items-center gap-1" href={source.url} target="_blank" rel="noopener noreferrer">
                          {source.title}<ExternalLink size={12} aria-hidden />
                        </a>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            </div>
          ))}
          {busy && <p role="status" className="t-meta">Checking public sources…</p>}
        </div>
        <form className="space-y-2" onSubmit={(event) => { event.preventDefault(); void send(); }}>
          <label className="t-label block" htmlFor="business-chat-message">Message</label>
          <textarea id="business-chat-message" className="min-h-24 w-full rounded border border-border bg-surface p-3 text-sm focus:border-primary focus:outline-none"
            maxLength={800} required value={draft} disabled={!configured || busy}
            onChange={(event) => setDraft(event.target.value)} placeholder="Ask about a market, company, or outreach approach…" />
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="t-meta">Experiential Labs receives your message and recent replies.</p>
            <Button type="submit" variant="primary" loading={busy} disabled={!configured || !draft.trim()}
              iconRight={<ArrowUp size={15} aria-hidden />}>Send</Button>
          </div>
          {error && <p role="alert" className="text-sm text-danger">{error}</p>}
        </form>
      </div>
    </PageBody>
  );
}
