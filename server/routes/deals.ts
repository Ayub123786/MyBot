import { existsSync, createReadStream } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import {
  addDealFinding,
  assertDealIsolation,
  createDeal,
  dealDir,
  deleteDeal,
  dispatchDealTurn,
  exportMemoDocx,
  exportMemoPdf,
  exportMemoPdfHtml,
  getDeal,
  listDeals,
  updateDeal,
  DealIsolationError,
  DealModelNotAllowedError,
} from "../deals.ts";
import { saveDealAttachment } from "../attachments.ts";
import { canAccessDeal } from "../personal-chats.ts";
import type { RequestAuth } from "../request-auth.ts";
import { userKeyOwner } from "../user-keys.ts";
import { PASS, type RouteHandler } from "./table.ts";

export interface DealRouteDeps {
  broadcast?: (payload: Record<string, unknown>) => void;
  personalDeals?: boolean;
}

const formatUsdMillions = (usd: unknown, suffix = ""): string | undefined => {
  if (typeof usd !== "number" || !Number.isFinite(usd) || usd <= 0) return undefined;
  const formatted = usd >= 1e6 ? `$${(usd / 1e6).toFixed(1)}M` : usd >= 1e3 ? `$${(usd / 1e3).toFixed(0)}K` : `$${usd}`;
  return `${formatted}${suffix}`;
};

export function createDealRoutes(deps: DealRouteDeps = {}): RouteHandler {
  const isolateDeals = Boolean(deps.personalDeals);
  const canRead = (deal: { owner?: string; id?: string }, auth: RequestAuth) =>
    canAccessDeal(deal, userKeyOwner(auth), auth.kind === "loopback" || auth.scopes.includes("admin"), isolateDeals);
  return async ({ req, res, path, method, auth, json, readBody, url }) => {
    // 1. List all deals
    if (method === "GET" && path === "/api/deals") {
      try {
        const deals = listDeals().filter((deal) => canRead(deal, auth));
        return json(res, 200, { deals });
      } catch (error) {
        return json(res, 500, { error: error instanceof Error ? error.message : "Failed to list deals" });
      }
    }

    // 2. Create a new deal (accepts both canonical server fields and DealsView modal fields)
    if (method === "POST" && path === "/api/deals") {
      const body = await readBody(req);
      const schema = z.object({
        name: z.string().trim().optional(),
        company: z.string().trim().optional(),
        targetCompany: z.string().trim().optional(),
        stage: z.string().optional(),
        sector: z.string().optional(),
        targetCheck: z.string().optional(),
        targetCheckSizeUsd: z.number().nonnegative().optional(),
        valuation: z.string().optional(),
        valuationUsd: z.number().nonnegative().optional(),
        thesisAlignment: z.string().optional(),
        thesisSummary: z.string().optional(),
        allowedModels: z.array(z.string()).optional(),
      });
      const parsed = schema.safeParse(body);
      const company = parsed.success ? (parsed.data.company || parsed.data.targetCompany || "").trim() : "";
      const name = parsed.success ? (parsed.data.name || company).trim() : "";
      if (!parsed.success || !company || !name) {
        return json(res, 400, { error: "Company name is required." });
      }

      try {
        const deal = createDeal({
          name,
          company,
          stage: parsed.data.stage,
          sector: parsed.data.sector,
          targetCheck: parsed.data.targetCheck ?? formatUsdMillions(parsed.data.targetCheckSizeUsd),
          valuation: parsed.data.valuation ?? formatUsdMillions(parsed.data.valuationUsd, " Pre-Money"),
          thesisAlignment: parsed.data.thesisAlignment ?? parsed.data.thesisSummary,
          owner: isolateDeals ? (userKeyOwner(auth) ?? undefined) : undefined,
          allowedModels: parsed.data.allowedModels,
        });
        deps.broadcast?.({ type: "deals_updated", dealId: deal.id });
        return json(res, 201, { deal });
      } catch (error) {
        return json(res, 500, { error: error instanceof Error ? error.message : "Failed to create deal" });
      }
    }

    // Match /api/deals/:id...
    const dealMatch = /^\/api\/deals\/([a-z0-9][a-z0-9-]*)(?:\/(.*))?$/.exec(path);
    if (!dealMatch) return PASS;

    const dealId = dealMatch[1]!;
    const subPath = dealMatch[2] ?? "";
    const callerDealId = req.headers["x-deal-scope"] as string | undefined;
    if (isolateDeals && userKeyOwner(auth)) {
      try {
        if (!canRead(getDeal(dealId, callerDealId), auth)) {
          return json(res, 404, { error: "Deal not found" });
        }
      } catch (error) {
        if (error instanceof DealIsolationError) return json(res, error.status, { error: error.message });
      }
    }

    // Direct turn dispatch with server-enforced model governance
    if (method === "POST" && subPath === "dispatch-turn") {
      try {
        assertDealIsolation(dealId, callerDealId);
        const body = (await readBody(req)) as { model?: string; prompt?: string; botKey?: string };
        if (!body.model || !body.prompt) {
          return json(res, 400, { error: "Both 'model' and 'prompt' are required." });
        }
        const result = dispatchDealTurn({
          dealId,
          model: body.model,
          prompt: body.prompt,
          botKey: body.botKey,
        });
        return json(res, 200, result);
      } catch (error) {
        if (error instanceof DealModelNotAllowedError) {
          return json(res, 400, { error: error.message, code: error.code });
        }
        const status = error instanceof DealIsolationError ? error.status : 500;
        return json(res, status, { error: error instanceof Error ? error.message : "Dispatch failed" });
      }
    }

    // 3. Export to binary PDF (or printable HTML if ?format=html)
    if (method === "GET" && subPath === "export/pdf") {
      try {
        assertDealIsolation(dealId, callerDealId);
        const format = url.searchParams.get("format");
        if (format === "html") {
          const html = exportMemoPdfHtml(dealId);
          res.writeHead(200, {
            "content-type": "text/html; charset=utf-8",
            "content-disposition": `inline; filename="IC_Memo_${dealId}.html"`,
          });
          res.end(html);
          return;
        }

        const pdfBuffer = exportMemoPdf(dealId);
        res.writeHead(200, {
          "content-type": "application/pdf",
          "content-disposition": `attachment; filename="IC_Memo_${dealId}.pdf"`,
          "content-length": String(pdfBuffer.length),
        });
        res.end(pdfBuffer);
        return;
      } catch (error) {
        const status = error instanceof DealIsolationError ? error.status : 500;
        return json(res, status, { error: error instanceof Error ? error.message : "Export failed" });
      }
    }

    // 4. Export to DOCX
    if (method === "GET" && subPath === "export/docx") {
      try {
        assertDealIsolation(dealId, callerDealId);
        const docxBuffer = exportMemoDocx(dealId);
        res.writeHead(200, {
          "content-type": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
          "content-disposition": `attachment; filename="IC_Memo_${dealId}.docx"`,
          "content-length": String(docxBuffer.length),
        });
        res.end(docxBuffer);
        return;
      } catch (error) {
        const status = error instanceof DealIsolationError ? error.status : 500;
        return json(res, status, { error: error instanceof Error ? error.message : "Export failed" });
      }
    }

    // 5. Upload document to Data Room
    if (method === "POST" && subPath === "documents") {
      try {
        assertDealIsolation(dealId, callerDealId);
        const fileName = (url.searchParams.get("name") || "document.bin").trim();
        const rawType = Array.isArray(req.headers["content-type"])
          ? req.headers["content-type"][0]
          : req.headers["content-type"];
        const mime = rawType?.split(";")[0]?.trim().toLowerCase() || "application/octet-stream";

        const doc = await saveDealAttachment(dealId, req, fileName, mime, {
          authorizedDealId: callerDealId,
        });

        deps.broadcast?.({ type: "deal_documents_updated", dealId, docId: doc.id });
        return json(res, 201, { document: doc });
      } catch (error) {
        const status = error instanceof DealIsolationError ? error.status : 500;
        return json(res, status, { error: error instanceof Error ? error.message : "Upload failed" });
      }
    }

    // 6. Download raw data room document
    const fileMatch = /^documents\/([a-z0-9_-]+)\/file$/.exec(subPath);
    if (method === "GET" && fileMatch) {
      const docId = fileMatch[1]!;
      try {
        assertDealIsolation(dealId, callerDealId);
        const deal = getDeal(dealId, callerDealId);
        const doc = deal.documents.find((d) => d.id === docId);
        if (!doc) return json(res, 404, { error: "Document not found in this deal's data room." });

        const docFile = join(dealDir(dealId), "documents", `${doc.id}_${doc.fileName}`);
        if (!existsSync(docFile)) {
          return json(res, 404, { error: "Document file not found on disk." });
        }

        res.writeHead(200, {
          "content-type": doc.mime || "application/octet-stream",
          "content-disposition": `attachment; filename="${doc.fileName.replace(/["\r\n]/g, "_")}"`,
          "content-length": String(doc.bytes),
          "x-content-type-options": "nosniff",
        });
        createReadStream(docFile).pipe(res);
        return;
      } catch (error) {
        const status = error instanceof DealIsolationError ? error.status : 500;
        return json(res, status, { error: error instanceof Error ? error.message : "Document access failed" });
      }
    }

    // 7. Add bot finding
    if (method === "POST" && subPath === "findings") {
      try {
        assertDealIsolation(dealId, callerDealId);
        const body = await readBody(req);
        const finding = addDealFinding(dealId, body);
        deps.broadcast?.({ type: "deal_findings_updated", dealId, findingId: finding.id });
        return json(res, 201, { finding });
      } catch (error) {
        const status = error instanceof DealIsolationError ? error.status : 500;
        return json(res, status, { error: error instanceof Error ? error.message : "Failed to record finding" });
      }
    }

    // 8. Get deal details
    if (method === "GET" && subPath === "") {
      try {
        const deal = getDeal(dealId, callerDealId);
        return json(res, 200, { deal });
      } catch (error) {
        const status = error instanceof DealIsolationError ? error.status : 404;
        return json(res, status, { error: error instanceof Error ? error.message : "Deal not found" });
      }
    }

    // 9. Update deal metadata / memo
    if (method === "PATCH" && subPath === "") {
      try {
        assertDealIsolation(dealId, callerDealId);
        const body = await readBody(req);
        const updated = updateDeal(dealId, body);
        deps.broadcast?.({ type: "deal_updated", dealId });
        return json(res, 200, { deal: updated });
      } catch (error) {
        const status = error instanceof DealIsolationError ? error.status : 500;
        return json(res, status, { error: error instanceof Error ? error.message : "Update failed" });
      }
    }

    // 10. Delete deal
    if (method === "DELETE" && subPath === "") {
      try {
        assertDealIsolation(dealId, callerDealId);
        deleteDeal(dealId);
        deps.broadcast?.({ type: "deal_deleted", dealId });
        return json(res, 200, { ok: true });
      } catch (error) {
        const status = error instanceof DealIsolationError ? error.status : 500;
        return json(res, status, { error: error instanceof Error ? error.message : "Delete failed" });
      }
    }

    return PASS;
  };
}
