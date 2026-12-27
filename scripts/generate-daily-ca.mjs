import fs from "node:fs";
import path from "node:path";
import { initializeApp, cert, getApps } from "firebase-admin/app";
import { getFirestore } from "firebase-admin/firestore";

const DEFAULT_PROMPT = `Date: {{DATE}}
Indian competitive exams (UPSC/SSC/Banking) ke liye is date ka Current Affairs banao.
Strict JSON format mein return karo (koi extra text nahi):
{
  "eventsRaw": "### 1. Heading\\n• Point\\n[Static Connect]\\n• Fact",
  "trapsRaw": "• Trap 1",
  "mcqs": [
    {
      "question": "Question text?",
      "options": ["Option A", "Option B", "Option C", "Option D"],
      "answer": 0,
      "explanation": "Short explanation"
    }
  ]
}`;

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
  const projectId = process.env.FIREBASE_PROJECT_ID || serviceAccount.project_id;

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

async function generateWithGemini(finalPrompt, apiKey) {
  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent?key=${encodeURIComponent(apiKey)}`;

  const res = await fetch(endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      contents: [{ parts: [{ text: finalPrompt }] }],
      generationConfig: {
        responseMimeType: "application/json"
      }
    })
  });

  const data = await res.json();
  if (!res.ok) {
    throw new Error(data?.error?.message || `Gemini HTTP ${res.status}`);
  }

  const rawText = data?.candidates?.[0]?.content?.parts?.[0]?.text || "{}";
  return JSON.parse(rawText);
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

  console.log(`Generating Daily CA for ${targetDate} (IST)...`);
  const parsed = await generateWithGemini(finalPrompt, geminiKey);

  const docPayload = {
    dateId: targetDate,
    eventsRaw: String(parsed.eventsRaw || "").trim(),
    trapsRaw: String(parsed.trapsRaw || "").trim(),
    mcqs: Array.isArray(parsed.mcqs) ? parsed.mcqs : [],
    generatedBy: "github-actions-gemini",
    updatedAt: Date.now()
  };

  await db.collection("daily_current_affairs").doc(targetDate).set(docPayload, { merge: true });
  console.log(`Saved daily_current_affairs/${targetDate} successfully.`);
}

main().catch((err) => {
  console.error("Daily CA generation failed:", err);
  process.exit(1);
});
