import fs from "node:fs";
import path from "node:path";
import { initializeApp, cert, getApps } from "firebase-admin/app";
import { getFirestore } from "firebase-admin/firestore";

const DEFAULT_PROMPT = `ROLE: SENIOR EXAM ANALYST & CURRENT AFFAIRS CONTENT STRATEGIST

Target Date (IST): {{DATE}}

BPSC, UPSC, SSC, Banking ke liye {{DATE}} ka exam-ready Current Affairs banao.
- Official sources (PIB, PRS, Bihar IPRD/Gazette, Ministries, RBI, ISRO, ECI) ko priority do.
- Bihar-specific news + BPSC Static GS connect rakho.
- Exam Traps aur MCQs BILKUL mat banao.

STRICT OUTPUT RULE:
Response mein SIRF 1 fenced code block (\`\`\`text ... \`\`\`) do. Block ke bahar koi intro/outro text mat likho.
Dates, numbers, percentages, amounts (₹), ministries, committees, acts, articles, ranks, places aur names ko hamesha **bold** mein likho.

Har event ka exact format yahi rahe:
### Category: Topic Heading
[Topic]
1. What happened and why is this event important/unique?
- **Key summary**
2. Key points of event
- **point 1**

[Static connect]
- **point 1**

[Sources]
- **PIB**: https://pib.gov.in/...`;

function getISTDateId() {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Kolkata",
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  }).format(new Date());
}

function initFirebaseAdmin() {
  if (getApps().length) return getFirestore();

  const rawJson = process.env.FIREBASE_SERVICE_ACCOUNT_JSON || "";
  if (!rawJson.trim()) {
    throw new Error("FIREBASE_SERVICE_ACCOUNT_JSON secret missing hai.");
  }

  const serviceAccount = JSON.parse(rawJson);
  const projectId = process.env.FIREBASE_PROJECT_ID || serviceAccount.project_id || "chatting-63dc5";

  initializeApp({
    credential: cert(serviceAccount),
    projectId
  });

  return getFirestore();
}

async function loadPromptTemplate(db) {
  const filePath = path.resolve(process.cwd(), "config/ca_prompt.txt");
  if (fs.existsSync(filePath)) {
    const content = fs.readFileSync(filePath, "utf8").trim();
    if (content) return content;
  }

  try {
    const snap = await db.doc("admin_config/ai_ca_prompt").get();
    if (snap.exists && snap.data()?.promptTemplate) {
      return String(snap.data().promptTemplate).trim();
    }
  } catch (err) {
    console.warn("Firestore prompt fallback failed:", err.message);
  }

  return DEFAULT_PROMPT;
}

function parseSingleEventsBlock(rawText) {
  const text = String(rawText || "");
  const match = text.match(/```(?:[a-zA-Z0-9_-]+)?\s*\n([\s\S]*?)```/);
  const eventsRaw = (match ? match[1] : text)
    .replace(/\n###\s*(?:MOST IMPORTANT EXAM TRAPS|EXAM TRAPS)[\s\S]*$/i, "")
    .trim();

  if (!eventsRaw) {
    throw new Error("Events block empty mila.");
  }

  return {
    eventsRaw,
    trapsRaw: "",
    mcqs: []
  };
}

async function generateWithGemini(finalPrompt, apiKey) {
  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent?key=${encodeURIComponent(apiKey)}`;

  const res = await fetch(endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      contents: [{ parts: [{ text: finalPrompt }] }],
      generationConfig: {
        temperature: 0.3,
        maxOutputTokens: 8192
      }
    })
  });

  const data = await res.json();
  if (!res.ok) {
    throw new Error(data?.error?.message || `Gemini HTTP ${res.status}`);
  }

  const rawText = (data?.candidates?.[0]?.content?.parts || [])
    .map((p) => p.text || "")
    .join("\n");

  return parseSingleEventsBlock(rawText);
}

async function main() {
  const geminiKey = (process.env.GEMINI_API_KEY || "").trim();
  if (!geminiKey) {
    throw new Error("GEMINI_API_KEY secret missing hai.");
  }

  const db = initFirebaseAdmin();
  const targetDate = (process.env.TARGET_DATE || "").trim() || getISTDateId();
  const template = await loadPromptTemplate(db);
  const finalPrompt = template.replaceAll("{{DATE}}", targetDate);

  console.log(`Generating Daily CA (1-block events-only) for ${targetDate} (IST)...`);
  const parsed = await generateWithGemini(finalPrompt, geminiKey);

  const docPayload = {
    dateId: targetDate,
    eventsRaw: parsed.eventsRaw,
    trapsRaw: "",
    mcqs: [],
    generatedBy: "gemini-1-codeblock-events-only",
    updatedAt: Date.now()
  };

  await db.collection("daily_current_affairs").doc(targetDate).set(docPayload, { merge: true });
  console.log(`Saved daily_current_affairs/${targetDate} (events-only) successfully.`);
}

main().catch((err) => {
  console.error("Daily CA generation failed:", err);
  process.exit(1);
});
