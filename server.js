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

function speechText(text) {
  return (text || "")
    .toLowerCase()
    .replace(/[’‘]/g, "'")
    .replace(/\s+/g, " ")
    .trim();
}

function isComfortVisit(t) {
  const retainerProblem =
    /\bretainer\b/.test(t) &&
    /\b(broke|broken|cracked|crack|does not fit|doesn't fit|doesnt fit)\b/.test(t);
  const bracketProblem =
    /\bbracket\b/.test(t) &&
    /\b(broken|loose|popped|came off|fell off|fell|off)\b/.test(t);

  return (
    t.includes("comfort") ||
    /\bwire\b/.test(t) ||
    /\bpoking\b/.test(t) ||
    /\bpokey\b/.test(t) ||
    /\bpoke\b/.test(t) ||
    t.includes("sticking out") ||
    t.includes("rubbing") ||
    /\bhurting\b/.test(t) ||
    /\bsore\b/.test(t) ||
    /\bpain\b/.test(t) ||
    /\bswelling\b/.test(t) ||
    t.includes("broken appliance") ||
    /\bexpander\b/.test(t) ||
    /\bloose band\b/.test(t) ||
    /\bband came off\b/.test(t) ||
    /\bcame off\b/.test(t) ||
    /\bfell off\b/.test(t) ||
    /\bpopped off\b/.test(t) ||
    /\bbracket\b/.test(t) ||
    bracketProblem ||
    retainerProblem
  );
}

function isReschedule(t) {
  return (
    t.includes("reschedule") ||
    t.includes("cancel") ||
    t.includes("change appointment") ||
    t.includes("change my appointment") ||
    t.includes("move appointment") ||
    t.includes("move my appointment") ||
    t.includes("push back") ||
    t.includes("can't make it") ||
    t.includes("cannot make it") ||
    t.includes("cant make it") ||
    t.includes("won't be able to make it") ||
    t.includes("wont be able to make it") ||
    t.includes("will not be able to make it") ||
    t.includes("won't make it") ||
    t.includes("wont make it") ||
    t.includes("running late") ||
    t.includes("late for") ||
    t.includes("can't come in") ||
    t.includes("cannot come in") ||
    t.includes("cant come in") ||
    (/\bbump\b/.test(t) && /\bappointment\b/.test(t)) ||
    (/\bmove\b/.test(t) && /\bappointment\b/.test(t)) ||
    (/\bchange\b/.test(t) && /\bappointment\b/.test(t))
  );
}

function isBookingRequest(t) {
  return (
    /\b(schedule|book)\b/.test(t) ||
    t.includes("make an appointment") ||
    t.includes("make appointment") ||
    t.includes("set up an appointment") ||
    t.includes("set up appointment") ||
    t.includes("need an appointment") ||
    t.includes("come in") ||
    t.includes("see the doctor")
  );
}

function isSchedule(t) {
  return (
    isBookingRequest(t) ||
    t.includes("new patient") ||
    t.includes("first visit") ||
    t.includes("braces") ||
    t.includes("invisalign") ||
    t.includes("aligner") ||
    t.includes("consultation") ||
    /\bconsult\b/.test(t) ||
    t.includes("retainer check")
  );
}

function mentionsOfficeHours(text) {
  const t = speechText(text);
  const day =
    "(?:mondays?|tuesdays?|wednesdays?|thursdays?|fridays?|saturdays?|sundays?|mon|tue|tues|wed|thu|thur|thurs|fri|sat|sun)";

  return (
    t.includes("office hours") ||
    t.includes("business hours") ||
    t.includes("what are your hours") ||
    t.includes("when are you open") ||
    t.includes("are you open") ||
    t.includes("what time") ||
    t.includes("closing time") ||
    /\bopen today\b/.test(t) ||
    new RegExp(`\\bopen(?:\\s+on)?\\s+${day}\\b`).test(t) ||
    /\bhours\b/.test(t) ||
    /\bclosing\b/.test(t) ||
    /\bclosed\b/.test(t) ||
    /\b(do you|when do you|time you)\s+close\b/.test(t)
  );
}

function isInfoQuestion(t) {
  return (
    /\bquestions?\b/.test(t) ||
    /\b(insurance|billing|payment|balance|address|location|directions|parking|forms|paperwork|records)\b/.test(t) ||
    /\b(cost|price|quote)\b/.test(t) ||
    /\bbills?\b/.test(t) ||
    /\bpay\b/.test(t) ||
    t.includes("how much") ||
    t.includes("where are you") ||
    t.includes("where do i") ||
    /\bpark(?:ing)?\b/.test(t) ||
    t.includes("lost retainer") ||
    t.includes("new retainer") ||
    t.includes("x-ray") ||
    t.includes("xray") ||
    t.includes("x ray")
  );
}

function isQuestion(t) {
  return (
    isInfoQuestion(t) ||
    t.includes("retainer") ||
    t.includes("account")
  );
}

function isOtherOffice(t) {
  return (
    t.includes("other office") ||
    t.includes("other dentist") ||
    t.includes("other dental") ||
    t.includes("dental office") ||
    t.includes("dental lab") ||
    t.includes("lab calling") ||
    t.includes("from the lab") ||
    t.includes("oral surgeon") ||
    t.includes("periodontist") ||
    t.includes("pediatric dentist") ||
    /\bdentist\b/.test(t) ||
    /\breferral\b/.test(t) ||
    /calling from\b.*\b(office|dental|dentist|lab)\b/.test(t)
  );
}

function classifyIntent(text) {
  const t = speechText(text);

  if (isComfortVisit(t)) return "comfort-visit";
  if (isReschedule(t)) return "reschedule";
  if (isInfoQuestion(t) && !isBookingRequest(t)) return "question";
  if (isSchedule(t)) return "schedule";
  if (mentionsOfficeHours(t)) return "office-hours";
  if (isQuestion(t)) return "question";
  if (isOtherOffice(t)) return "other-office";

  return "other";
}

function isDecliningFurtherHelp(text) {
  const t = speechText(text)
    .replace(/[^a-z0-9'\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();

  if (!t) return false;

  const intent = classifyIntent(text);
  if (intent !== "other" && intent !== "question") return false;
  if (intent === "question" && !/\b(no questions?|nothing else)\b/.test(t)) {
    return false;
  }

  return (
    /^(no|nope|nah)\b/.test(t) ||
    /\bnothing(\s+else)?\b/.test(t) ||
    /\b(thanks|thank you)\b/.test(t) ||
    /\b(goodbye|good bye|bye|hang up)\b/.test(t) ||
    /\b(that'?s all|that is all|that'?s it|all set|i'?m good|i am good)\b/.test(t)
  );
}

function looksEmergency(text) {
  const t = speechText(text);
  return (
    t.includes("emergency") ||
    t.includes("bleeding") ||
    t.includes("uncontrolled bleeding") ||
    t.includes("severe swelling") ||
    t.includes("severe pain") ||
    t.includes("swollen face") ||
    t.includes("face is swollen") ||
    t.includes("face swollen") ||
    t.includes("can't breathe") ||
    t.includes("cannot breathe") ||
    t.includes("cant breathe") ||
    t.includes("can't swallow") ||
    t.includes("cannot swallow") ||
    t.includes("cant swallow") ||
    t.includes("trauma") ||
    t.includes("accident") ||
    t.includes("knocked out") ||
    t.includes("knocked a tooth") ||
    t.includes("avulsed") ||
    t.includes("hit in the mouth") ||
    t.includes("hit in the face") ||
    t.includes("hit in my mouth") ||
    t.includes("hit in my face") ||
    t.includes("hit my mouth") ||
    t.includes("hit my face")
  );
}

function isNewPatientConsultation(text) {
  const t = (text || "").toLowerCase();
  return (
    t.includes("new patient consultation") ||
    t.includes("new patient consult") ||
    t.includes("new patient") ||
    t.includes("first visit") ||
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

function resolvedCallLabel(session) {
  if (session.callTypeLabel) return session.callTypeLabel;

  const intent =
    session.intent ||
    (session.pendingReason ? classifyIntent(session.pendingReason) : "");
  const labels = {
    reschedule: "Reschedule",
    schedule: "Schedule",
    "comfort-visit": "Comfort Visit",
    question: "Question",
    "other-office": "Other Office",
    "office-hours": "Office Hours",
  };

  return labels[intent] || "Call";
}

async function notifyEarlyDisconnect(session) {
  const lines = [
    `${getTextHeader(resolvedCallLabel(session))} (Call disconnected early)`,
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

  const notes = session.reason || session.pendingReason;
  if (notes) {
    lines.push(`Question/Notes: ${notes}`);
  }

  await safeText(officeLineTextNumber, lines.join("\n"));
}

async function handleEmergency(session, ws, details) {
  session.callTypeLabel = "Emergency";
  session.reason = details;
  session.stage = "finish";

  const body = `🚨 POSSIBLE ORTHO EMERGENCY
Patient: ${session.patientName || "Not captured"}
Caller: ${session.callerNumber || "Unknown"}
Details: ${details}`;

  await safeText(doctorEmergencyNumber, body);
  await safeText(officeLineTextNumber, body);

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
}

async function continueIntake(session, ws, userText) {
  if (looksEmergency(userText)) {
    await handleEmergency(session, ws, userText);
    return;
  }

  session.reason = userText;
  session.intent = classifyIntent(userText);

  const lead = session.acknowledgeName ? `Thank you, ${session.patientName}. ` : "";
  session.acknowledgeName = false;
  const say = (text) => sendTextToken(ws, `${lead}${text}`);

  if (session.intent === "reschedule") {
    session.callTypeLabel = "Reschedule";
    session.stage = "ask-times";
    say(
      "We are sorry you can't make it. Can you give me some preferred days and times that I can send the team so they can look into some alternative options for you?"
    );
    return;
  }

  if (session.intent === "schedule") {
    session.callTypeLabel = "Schedule";

    if (isNewPatientConsultation(userText)) {
      session.callTypeLabel = "New Patient Consultation";
      session.appointmentType = userText;
      session.reason = "New patient consultation";
      session.stage = "ask-times";
      say(
        "Wonderful. We offer complimentary consultations, and we treat the whole family, children, teens, and adults. What days and times usually work best for you?"
      );
      return;
    }

    if (/\bretainer check\b/i.test(userText)) {
      session.appointmentType = "Retainer check";
      session.stage = "ask-times";
      say("Thank you. What days and times usually work best for you?");
      return;
    }

    session.stage = "ask-appointment-type";
    say(
      "Got it. What kind of appointment is this for? For example, a new patient consultation, braces appointment, retainer check, or new retainer."
    );
    return;
  }

  if (session.intent === "comfort-visit") {
    session.callTypeLabel = "Comfort Visit";
    session.stage = "ask-comfort-details";
    say("In a few words, please let us know what is going on.");
    return;
  }

  if (session.intent === "question") {
    session.callTypeLabel = "Question";
    session.stage = "ask-question-details";
    say("What would you like to ask the team?");
    return;
  }

  if (session.intent === "other-office") {
    session.callTypeLabel = "Other Office";
    session.stage = "ask-other-office-name";
    say("Thank you. What dental office or lab are you calling from?");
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
          pendingReason: "",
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
        if (looksEmergency(userText)) {
          await handleEmergency(session, ws, userText);
          return;
        }

        if (mentionsOfficeHours(userText)) {
          const intent = classifyIntent(userText);
          if (intent !== "office-hours" && intent !== "other") {
            session.pendingReason = userText;
            session.intent = intent;
          }
          session.stage = "ask-after-office-hours";
          sendTextToken(ws, OFFICE_HOURS_REPLY);
          return;
        }

        if (session.pendingReason && isDecliningFurtherHelp(userText)) {
          session.stage = "finish";
          session.pendingReason = "";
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

        session.patientName = userText;

        if (session.pendingReason) {
          const reason = session.pendingReason;
          session.pendingReason = "";
          session.acknowledgeName = true;
          await continueIntake(session, ws, reason);
          return;
        }

        session.stage = "ask-reason";
        sendTextToken(
          ws,
          "Thank you. How can we help today? You can say schedule an appointment, reschedule, comfort visit, ask a question, office hours, or other office."
        );
        return;
      }

      if (session.stage === "ask-reason") {
        await continueIntake(session, ws, userText);
        return;
      }

      if (session.stage === "ask-after-office-hours") {
        if (isDecliningFurtherHelp(userText)) {
          session.stage = "finish";
          session.pendingReason = "";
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

        if (looksEmergency(userText)) {
          await handleEmergency(session, ws, userText);
          return;
        }

        if (mentionsOfficeHours(userText) && classifyIntent(userText) === "office-hours") {
          sendTextToken(ws, OFFICE_HOURS_REPLY);
          return;
        }

        if (!session.patientName) {
          const intent = classifyIntent(userText);
          if (!(session.pendingReason && (intent === "other" || intent === "office-hours"))) {
            session.pendingReason = userText;
            session.intent = intent;
          }
          session.stage = "ask-name";
          sendTextToken(
            ws,
            "I can help with that. Please say the patient's first and last name."
          );
          return;
        }

        await continueIntake(session, ws, userText);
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
        session.stage = "finish";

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

      sessions.delete(currentCallSid);

      // Finished calls already texted the office. A caller who only heard
      // office hours and hung up should not text the office either.
      if (
        !session ||
        session.stage === "finish" ||
        session.stage === "ask-after-office-hours"
      ) {
        return;
      }

      await notifyEarlyDisconnect(session);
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