const express = require("express");
const http = require("http");
const WebSocket = require("ws");
const twilio = require("twilio");

const app = express();
app.use(express.urlencoded({ extended: false }));
app.use(express.json());

const server = http.createServer(app);
const wss = new WebSocket.Server({ server, path: "/conversation-relay" });

// ===== CONFIG =====
const accountSid = process.env.TWILIO_ACCOUNT_SID;
const authToken = process.env.TWILIO_AUTH_TOKEN;
const publicHost = process.env.PUBLIC_HOST; // example: ortho-receptionist-uc4w.onrender.com
const client = twilio(accountSid, authToken);

const twilioNumber = "+17144770304";
const officeLineTextNumber = "+17149420707";
const doctorEmergencyNumber = "+17145007127";

const ELEVENLABS_VOICE = "gJx1vCzNCD1EQHT212Ls";
const OFFICE_HOURS_REPLY = [
  "Our office hours are Monday, 11 a.m. to 5 p.m.",
  "Tuesdays alternate between 11 a.m. to 5 p.m. and 9 a.m. to 5 p.m.",
  "Wednesday and Thursday, 9 a.m. to 5 p.m.",
  "We are closed Friday through Sunday.",
  "We also close briefly for lunch midday.",
  "Is there anything else we can help you with today? You can say schedule an appointment, reschedule, comfort visit, ask a question, other office, or no.",
].join(" ");

// In-memory call sessions by callSid
const sessions = new Map();

// ===== HELPERS =====
function formatPhoneNumber(number) {
  if (!number) return "";

  const raw = String(number).trim();

  if (/^\+\d{10,15}$/.test(raw)) return raw;

  const cleaned = raw.replace(/\D/g, "");

  if (cleaned.length === 10) return `+1${cleaned}`;
  if (cleaned.length === 11 && cleaned.startsWith("1")) return `+${cleaned}`;

  return "";
}

async function safeText(to, body) {
  try {
    const formattedTo = formatPhoneNumber(to);
    if (!formattedTo || !body) {
      console.log("Skipping text - invalid number or empty body:", to);
      return;
    }

    await client.messages.create({
      body,
      from: twilioNumber,
      to: formattedTo,
    });

    console.log(`Text sent to ${formattedTo}`);
  } catch (err) {
    console.error(`Failed to text ${to}:`, err.message);
  }
}

function normalizeSpeech(text) {
  return (text || "").trim().replace(/\s+/g, " ");
}

function classifyIntent(text) {
  const t = (text || "").toLowerCase();

  if (
    t.includes("reschedule") ||
    t.includes("change appointment") ||
    t.includes("move appointment")
  ) {
    return "reschedule";
  }

  if (
    t.includes("schedule") ||
    t.includes("book appointment") ||
    t.includes("make appointment") ||
    t.includes("consultation") ||
    t.includes("consult")
  ) {
    return "schedule";
  }

  if (
    t.includes("comfort") ||
    t.includes("pokey wire") ||
    t.includes("broken bracket") ||
    t.includes("wire") ||
    t.includes("pain") ||
    t.includes("swelling") ||
    t.includes("trauma") ||
    t.includes("loose band")
  ) {
    return "comfort-visit";
  }

  if (
    t.includes("office hours") ||
    t.includes("when are you open") ||
    t.includes("what time") ||
    /\bhours\b/.test(t) ||
    /\bopen\b/.test(t) ||
    /\bclosing\b/.test(t) ||
    /\bclosed\b/.test(t) ||
    /\bclose\b/.test(t)
  ) {
    return "office-hours";
  }

  if (
    t.includes("question") ||
    t.includes("insurance") ||
    t.includes("billing") ||
    t.includes("retainer") ||
    t.includes("account")
  ) {
    return "question";
  }

  if (
    t.includes("other office") ||
    t.includes("other dentist") ||
    t.includes("other dental") ||
    t.includes("dental office") ||
    t.includes("dental lab") ||
    t.includes("lab calling") ||
    t.includes("from the lab")
  ) {
    return "other-office";
  }

  return "other";
}

function isDecliningFurtherHelp(text) {
  const t = (text || "")
    .toLowerCase()
    .replace(/[^a-z0-9'\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();

  if (!t) return false;

  if (classifyIntent(text) === "office-hours") return false;

  const asksForSomethingElse =
    /\b(schedule|reschedule|appointment|comfort|question|billing|insurance|retainer|other office|other dentist|dental office|dental lab)\b/.test(
      t
    ) && !/\b(no questions?|nothing else)\b/.test(t);

  if (asksForSomethingElse) return false;

  return (
    /^(no|nope|nah)\b/.test(t) ||
    /\bnothing(\s+else)?\b/.test(t) ||
    /\b(thanks|thank you)\b/.test(t) ||
    /\b(goodbye|good bye|bye|hang up)\b/.test(t) ||
    /\b(that'?s all|that is all|that'?s it|all set|i'?m good|i am good)\b/.test(t)
  );
}

function looksEmergency(text) {
  const t = (text || "").toLowerCase();
  return (
    t.includes("emergency") ||
    t.includes("bleeding") ||
    t.includes("severe swelling") ||
    t.includes("can't breathe") ||
    t.includes("trauma") ||
    t.includes("accident")
  );
}

function isNewPatientConsultation(text) {
  const t = (text || "").toLowerCase();
  return (
    t.includes("new patient consultation") ||
    t.includes("new patient consult") ||
    t.includes("consultation") ||
    t.includes("consult")
  );
}

function getTextHeader(typeLabel) {
  switch (typeLabel) {
    case "New Patient Consultation":
      return "🔥 New Patient Consultation";
    case "Schedule":
      return "📅 Schedule Appointment";
    case "Reschedule":
      return "📅 Reschedule Appointment";
    case "Comfort Visit":
      return "❗ Comfort Visit";
    case "Question":
      return "❓ Question";
    case "Other Office":
      return "🏢 Other Office";
    case "Call":
      return "📞 Call";
    default:
      return `📞 ${typeLabel || "Call"}`;
  }
}

function sendTextToken(ws, token, last = true) {
  ws.send(
    JSON.stringify({
      type: "text",
      token,
      last,
      interruptible: true,
      preemptible: true,
    })
  );
}

function endConversation(ws, handoffData = {}) {
  ws.send(
    JSON.stringify({
      type: "end",
      handoffData: JSON.stringify(handoffData),
    })
  );
}

async function notifyIncompleteCall(session) {
  const lines = [
    getTextHeader("Call"),
    `Patient: ${session.patientName || "No answer"}`,
    `Caller: ${session.callerNumber || "Unknown"}`,
  ];

  await safeText(officeLineTextNumber, lines.join("\n"));
}

async function finalizeAndNotify(session, ws) {
  const resolvedType = session.callTypeLabel || session.intent || "Call";
  const lines = [
    getTextHeader(resolvedType),
    `Patient: ${session.patientName || "Not captured"}`,
    `Caller: ${session.callerNumber || "Unknown"}`,
  ];

  if (session.appointmentType) {
    lines.push(`Appointment type: ${session.appointmentType}`);
  }

  if (session.preferredTimes) {
    lines.push(`Preferred days/times: ${session.preferredTimes}`);
  }

  if (session.severity) {
    lines.push(`Severity: ${session.severity}`);
  }

  if (session.sameDayAvailability) {
    lines.push(`Available today: ${session.sameDayAvailability}`);
  }

  if (session.officeName) {
    lines.push(`Office/Lab: ${session.officeName}`);
  }

  if (session.reason && !session.appointmentType) {
    lines.push(`Question/Notes: ${session.reason}`);
  }

  await safeText(officeLineTextNumber, lines.join("\n"));

  sendTextToken(
    ws,
    "Thank you. I passed your information to the team. Someone will get back to you shortly."
  );

  setTimeout(() => {
    endConversation(ws, {
      reason: "intake-complete",
      callSid: session.callSid,
      patientName: session.patientName,
      intent: session.intent,
    });
  }, 7000);
}

async function finalizeNewPatientConsultation(session, ws) {
  const lines = [
    getTextHeader("New Patient Consultation"),
    `Patient: ${session.patientName || "Not captured"}`,
    `Caller: ${session.callerNumber || "Unknown"}`,
  ];

  if (session.appointmentType) {
    lines.push(`Appointment type: ${session.appointmentType}`);
  }

  if (session.preferredTimes) {
    lines.push(`Preferred days/times: ${session.preferredTimes}`);
  }

  await safeText(officeLineTextNumber, lines.join("\n"));

  sendTextToken(
    ws,
    "The team will get back to you shortly. In the meantime, if you'd like to check availability and or book online, please visit messenger dash smiles dot com."
  );

  setTimeout(() => {
    endConversation(ws, {
      reason: "new-patient-consultation",
      callSid: session.callSid,
      patientName: session.patientName,
      intent: session.intent,
    });
  }, 14000);
}

// ===== INBOUND CALL WEBHOOK =====
app.post("/voice", (req, res) => {
  const twiml = new twilio.twiml.VoiceResponse();
  const connect = twiml.connect();

  connect.conversationRelay({
    url: `wss://${publicHost}/conversation-relay`,
    ttsProvider: "ElevenLabs",
    voice: ELEVENLABS_VOICE,
    interruptible: "speech",
    welcomeGreeting:
      "Hi, thank you for calling Messenger Orthodontics. Our team is currently unavailable, but I'm a virtual receptionist and I'm here to gather a few details so our team can better assist you.",
  });

  res.type("text/xml");
  res.send(twiml.toString());
});

// ===== WEBSOCKET / CONVERSATION RELAY =====
wss.on("connection", (ws) => {
  let currentCallSid = null;

  ws.on("message", async (raw) => {
    try {
      const msg = JSON.parse(raw.toString());

      if (msg.type === "setup") {
        currentCallSid = msg.callSid;

        const session = {
          callSid: msg.callSid,
          callerNumber: formatPhoneNumber(msg.from || ""),
          patientName: "",
          intent: "",
          callTypeLabel: "",
          reason: "",
          appointmentType: "",
          preferredTimes: "",
          severity: "",
          sameDayAvailability: "",
          officeName: "",
          stage: "ask-name",
        };

        sessions.set(msg.callSid, session);

        sendTextToken(ws, "Please say the patient's first and last name.");
        return;
      }

      if (msg.type !== "prompt" || !msg.last || !currentCallSid) {
        return;
      }

      const session = sessions.get(currentCallSid);
      if (!session) return;

      const userText = normalizeSpeech(msg.voicePrompt || "");
      if (!userText) {
        if (session.stage === "ask-name") {
          sendTextToken(ws, "I'm sorry, I didn't catch that. Please say the patient's first and last name.");
        } else if (session.stage === "ask-reason") {
          sendTextToken(ws, "I'm sorry, I didn't catch that. Please briefly tell me what you need help with today.");
        } else if (session.stage === "ask-after-office-hours") {
          sendTextToken(
            ws,
            "I'm sorry, I didn't catch that. Do you need anything else today? You can say schedule an appointment, reschedule, comfort visit, ask a question, other office, or no."
          );
        } else if (session.stage === "ask-appointment-type") {
          sendTextToken(ws, "I'm sorry, I didn't catch that. What kind of appointment is this for? For example, a new patient consultation, braces appointment, retainer check, or new retainer.");
        } else if (session.stage === "ask-times") {
          sendTextToken(ws, "I'm sorry, I didn't catch that. What days and times usually work best for you?");
        } else if (session.stage === "ask-question-details") {
          sendTextToken(ws, "I'm sorry, I didn't catch that. What would you like to ask the team?");
        } else if (session.stage === "ask-comfort-details") {
          sendTextToken(ws, "I'm sorry, I didn't catch that. In a few words, please let us know what is going on.");
        } else if (session.stage === "ask-severity") {
          sendTextToken(ws, "I'm sorry, I didn't catch that. Would you describe it as mild, moderate, or urgent?");
        } else if (session.stage === "ask-same-day-availability") {
          sendTextToken(ws, "I'm sorry, I didn't catch that. We want to address this issue as soon as possible. Are you available today?");
        } else if (session.stage === "ask-other-office-name") {
          sendTextToken(ws, "I'm sorry, I didn't catch that. What dental office or lab are you calling from?");
        } else if (session.stage === "ask-other-office-question") {
          sendTextToken(ws, "I'm sorry, I didn't catch that. What question do you have for the team?");
        } else {
          sendTextToken(ws, "I'm sorry, I didn't catch that. Please say that one more time.");
        }
        return;
      }

      if (session.stage === "ask-name") {
        session.patientName = userText;
        session.stage = "ask-reason";

        sendTextToken(
          ws,
          "Thank you. How can we help today? You can say schedule an appointment, reschedule, comfort visit, ask a question, office hours, or other office."
        );
        return;
      }

      if (session.stage === "ask-after-office-hours") {
        if (isDecliningFurtherHelp(userText)) {
          session.stage = "finish";
          sendTextToken(
            ws,
            "You're welcome. Thank you for calling Messenger Orthodontics. Goodbye."
          );

          setTimeout(() => {
            endConversation(ws, {
              reason: "office-hours-complete",
              callSid: session.callSid,
              patientName: session.patientName,
              intent: session.intent,
            });
          }, 4000);

          sessions.delete(session.callSid);
          return;
        }

        session.stage = "ask-reason";
      }

      if (session.stage === "ask-reason") {
        session.reason = userText;
        session.intent = classifyIntent(userText);

        if (looksEmergency(userText)) {
          session.callTypeLabel = "Emergency";

          await safeText(
            doctorEmergencyNumber,
            `🚨 POSSIBLE ORTHO EMERGENCY
Patient: ${session.patientName || "Not captured"}
Caller: ${session.callerNumber || "Unknown"}
Details: ${session.reason}`
          );

          await safeText(
            officeLineTextNumber,
            `🚨 POSSIBLE ORTHO EMERGENCY
Patient: ${session.patientName || "Not captured"}
Caller: ${session.callerNumber || "Unknown"}
Details: ${session.reason}`
          );

          sendTextToken(
            ws,
            "Thank you. I've marked this as urgent and sent it to the team right away. If this is a serious medical emergency, please hang up and call 9 1 1."
          );

          setTimeout(() => {
            endConversation(ws, {
              reason: "possible-emergency",
              callSid: session.callSid,
            });
          }, 4000);

          sessions.delete(session.callSid);
          return;
        }

        if (session.intent === "reschedule") {
          session.callTypeLabel = "Reschedule";
          session.stage = "ask-times";
          sendTextToken(
            ws,
            "We are sorry you can't make it. Can you give me some preferred days and times that I can send the team so they can look into some alternative options for you?"
          );
          return;
        }

        if (session.intent === "schedule") {
          session.callTypeLabel = "Schedule";
          session.stage = "ask-appointment-type";
          sendTextToken(
            ws,
            "Got it. What kind of appointment is this for? For example, a new patient consultation, braces appointment, retainer check, or new retainer."
          );
          return;
        }

        if (session.intent === "comfort-visit") {
          session.callTypeLabel = "Comfort Visit";
          session.stage = "ask-comfort-details";
          sendTextToken(
            ws,
            "In a few words, please let us know what is going on."
          );
          return;
        }

        if (session.intent === "question") {
          session.callTypeLabel = "Question";
          session.stage = "ask-question-details";
          sendTextToken(
            ws,
            "What would you like to ask the team?"
          );
          return;
        }

        if (session.intent === "other-office") {
          session.callTypeLabel = "Other Office";
          session.reason = "";
          session.stage = "ask-other-office-name";
          sendTextToken(
            ws,
            "Thank you. What dental office or lab are you calling from?"
          );
          return;
        }

        if (session.intent === "office-hours") {
          session.stage = "ask-after-office-hours";
          sendTextToken(ws, OFFICE_HOURS_REPLY);
          return;
        }

        session.stage = "finish";
        await finalizeAndNotify(session, ws);
        sessions.delete(session.callSid);
        return;
      }

      if (session.stage === "ask-appointment-type") {
        session.appointmentType = userText;

        if (isNewPatientConsultation(userText)) {
          session.callTypeLabel = "New Patient Consultation";
          session.reason = "New patient consultation";
          session.stage = "ask-times";

          sendTextToken(
            ws,
            "Wonderful. We offer complimentary consultations, and we treat the whole family, children, teens, and adults. What days and times usually work best for you?"
          );
          return;
        }

        session.stage = "ask-times";
        sendTextToken(
          ws,
          "Thank you. What days and times usually work best for you?"
        );
        return;
      }

      if (session.stage === "ask-times") {
        session.preferredTimes = userText;

        if (session.callTypeLabel === "New Patient Consultation") {
          session.stage = "finish";
          await finalizeNewPatientConsultation(session, ws);
          sessions.delete(session.callSid);
          return;
        }

        session.stage = "finish";
        await finalizeAndNotify(session, ws);
        sessions.delete(session.callSid);
        return;
      }

      if (session.stage === "ask-question-details") {
        session.reason = userText;
        session.stage = "finish";
        await finalizeAndNotify(session, ws);
        sessions.delete(session.callSid);
        return;
      }

      if (session.stage === "ask-other-office-name") {
        session.officeName = userText;
        session.stage = "ask-other-office-question";
        sendTextToken(
          ws,
          "Thank you. In a few words, what question do you have for the team?"
        );
        return;
      }

      if (session.stage === "ask-other-office-question") {
        session.reason = userText;
        session.stage = "finish";
        await finalizeAndNotify(session, ws);
        sessions.delete(session.callSid);
        return;
      }

      if (session.stage === "ask-comfort-details") {
        session.reason = userText;
        session.stage = "ask-severity";
        sendTextToken(
          ws,
          "Would you describe it as mild, moderate, or urgent?"
        );
        return;
      }

      if (session.stage === "ask-severity") {
        session.severity = userText;
        session.stage = "ask-same-day-availability";
        sendTextToken(
          ws,
          "Thank you. We want to address this issue as soon as possible. Are you available today?"
        );
        return;
      }

      if (session.stage === "ask-same-day-availability") {
        session.sameDayAvailability = userText;

        const lines = [
  getTextHeader(session.callTypeLabel || "Comfort Visit"),
  `Patient: ${session.patientName || "Not captured"}`,
  `Caller: ${session.callerNumber || "Unknown"}`,
];

        if (session.severity) {
          lines.push(`Severity: ${session.severity}`);
        }

        if (session.sameDayAvailability) {
          lines.push(`Available today: ${session.sameDayAvailability}`);
        }

        if (session.reason) {
          lines.push(`Question/Notes: ${session.reason}`);
        }

        await safeText(officeLineTextNumber, lines.join("\n"));

        sendTextToken(
          ws,
          "Great. We will get back to you shortly with available times."
        );

        setTimeout(() => {
          endConversation(ws, {
            reason: "comfort-visit-complete",
            callSid: session.callSid,
            patientName: session.patientName,
            intent: session.intent,
          });
        }, 3500);

        sessions.delete(session.callSid);
        return;
      }
    } catch (err) {
      console.error("WebSocket message error:", err.message);
      try {
        sendTextToken(
          ws,
          "I'm sorry, something went wrong. Please call us again in a moment."
        );
        endConversation(ws, { reason: "server-error" });
      } catch (_) {}
    }
  });

  ws.on("close", async () => {
    if (currentCallSid && sessions.has(currentCallSid)) {
      const session = sessions.get(currentCallSid);

      // A caller who only asked for office hours, then hung up, should not
      // text the office. That stage is intentionally left out of this check.
      if (session && session.stage === "ask-name") {
        await notifyIncompleteCall(session);
      } else if (session && session.stage === "ask-reason" && !session.reason) {
        await notifyIncompleteCall(session);
      }

      sessions.delete(currentCallSid);
    }
  });

  ws.on("error", (err) => {
    console.error("WebSocket error:", err.message);
  });
});

// ===== HEALTH CHECK =====
app.get("/", (req, res) => {
  res.send("Messenger Orthodontics Conversation Relay server is running.");
});

// ===== SERVER =====
const PORT = process.env.PORT || 5050;
server.listen(PORT, () => {
  console.log(`Server running on port ${PORT}`);
});