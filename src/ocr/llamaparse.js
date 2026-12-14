const LLAMAPARSE_BASE = "https://api.cloud.llamaindex.ai/api/v1/parsing";

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export const llamaparseProvider = {
  id: "llamaparse",
  name: "LlamaParse",
  requiresKey: true,
  secretEnvVar: "LLAMAPARSE_API_KEY",
  description: "Document & table-focused parser (10,000 free pages/month).",
  keyGuide: [
    "How to get a free LlamaParse API key:",
    "1. Visit https://cloud.llamaindex.ai/",
    "2. Sign up / log in and open 'API Keys' in the left sidebar.",
    "3. Generate a new API key (starts with `llx-...`).",
    "4. Send `/setkey llamaparse YOUR_API_KEY` here.",
  ].join("\n"),

  /**
   * Upload image to LlamaParse and poll briefly for markdown result.
   */
  async run({ getImage, apiKey }) {
    if (!apiKey) {
      const err = new Error("LlamaParse API key is missing.");
      err.status = 401;
      throw err;
    }

    const { buffer, contentType } = await getImage("full");
    const ext = contentType.includes("png") ? "png" : "jpg";
    const form = new FormData();
    form.append("file", new Blob([buffer], { type: contentType }), `image.${ext}`);

    const uploadRes = await fetch(`${LLAMAPARSE_BASE}/upload`, {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}` },
      body: form,
    });

    if (!uploadRes.ok) {
      const err = new Error(`LlamaParse upload error (${uploadRes.status})`);
      err.status = uploadRes.status;
      throw err;
    }

    const { id: jobId } = await uploadRes.json();
    if (!jobId) {
      throw new Error("LlamaParse did not return a job ID.");
    }

    // Poll up to ~15 seconds (staying safely inside Cloudflare's 30s waitUntil window)
    for (let i = 0; i < 10; i++) {
      await sleep(1500);
      const statusRes = await fetch(`${LLAMAPARSE_BASE}/job/${jobId}`, {
        headers: { Authorization: `Bearer ${apiKey}` },
      });
      if (!statusRes.ok) continue;
      const statusData = await statusRes.json();
      if (statusData.status === "SUCCESS") {
        const resultRes = await fetch(`${LLAMAPARSE_BASE}/job/${jobId}/result/markdown`, {
          headers: { Authorization: `Bearer ${apiKey}` },
        });
        if (!resultRes.ok) {
          throw new Error(`LlamaParse result fetch failed (${resultRes.status})`);
        }
        const resultData = await resultRes.json();
        return { text: String(resultData?.markdown || "").trim() };
      }
      if (statusData.status === "ERROR" || statusData.status === "FAILED") {
        throw new Error("LlamaParse job failed.");
      }
    }

    const timeoutErr = new Error("LlamaParse timed out within Worker execution window.");
    timeoutErr.status = 504;
    throw timeoutErr;
  },
};
