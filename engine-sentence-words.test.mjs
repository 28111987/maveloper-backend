// 7 DEC: the engine's own client sentence reaches the client as written.
// Before this, every one of these fell to INTERNAL ("The build stopped on our
// side. Please resubmit..."), which is false for a deliberate engine refusal.
// Run: node engine-sentence-words.test.mjs
import { plainReason, INTERNAL, DECLINED, FIGMA_TOO_MANY, BAD_LINK } from "./order-words.js";

let pass = 0, fail = 0;
function eq(name, expected, actual) {
  if (expected === actual) { pass++; console.log("PASS " + name); }
  else { fail++; console.log("FAIL " + name + "\n  expected: " + expected + "\n  actual:   " + actual); }
}

const PREFIX = "Claude Code bridge failed and automatic fallback is disabled.: ";
const RECORD = "\n\nFRAMEWORK_NOT_WRITTEN guard: section 41:2 overlap; refusal; fetch failed; 429; not found figma";

// The ten sentence shapes the engine writes (engine chat, 7 DEC 20:30). The
// first is Test_U8's real reason. Each must come back as itself.
const TEN = [
  'Mavloper could not write this design in the Mavlers coding structure: in the section "02b Find Your Corner Compact Desktop 600" two pieces of text are placed over each other, and 3 more places like it. Nothing was delivered.',
  "Mavloper could not write this design. Nothing was delivered.",
  "Mavloper could not read this design. Nothing was delivered.",
  "Mavloper could not make one of this design's pictures. Nothing was delivered.",
  "Mavloper could not fetch one of this design's background photos from Figma. Nothing was delivered. Please place the order again.",
  'Mavloper could not fetch one of this design\'s pictures from Figma (layer "Hero image"). Nothing was delivered. Please place the order again.',
  "Mavloper found nothing to write in this design's frame. Nothing was delivered. Check that the link names the email's own frame.",
  "Mavloper could not tell which frame is the email: the link names a page with 3 frames. Nothing was delivered.",
  'Mavloper wrote this design in the Mavlers coding structure, but its final check stopped the page: 1 text of the design is not on the page as text. Nothing was delivered.',
  "Mavloper could not prepare this design for writing (step 4). Nothing was delivered.",
];

TEN.forEach((t, i) => {
  eq(`S${i + 1} bare`, t, plainReason(t));
  eq(`S${i + 1} behind the handler prefix`, t, plainReason(PREFIX + t));
  eq(`S${i + 1} with the technical record after a blank line`, t, plainReason(PREFIX + t + RECORD));
  eq(`S${i + 1} with CRLF blank line`, t, plainReason(PREFIX + t + RECORD.replace(/\n/g, "\r\n")));
});

// Known-absent controls: what must NOT change.
eq("C1 an unrecognised reason is still INTERNAL", INTERNAL, plainReason("something nobody expected"));
eq("C2 a backend 'could not open this Figma file' wording is never passed through", false,
  plainReason("Mavloper could not open this Figma file with a wording nobody wrote. 404").startsWith("Mavloper could not open this Figma file with a wording"));
eq("C3 our DECLINED sentence maps to itself", DECLINED, plainReason(DECLINED));
eq("C4 a Figma 429 render failure keeps its own sentence (HAMILTON)", FIGMA_TOO_MANY,
  plainReason("THE COMPILER REFUSED\nGUARD: FIGMA_RENDER_INCOMPLETE\nMavloper could not make one of this design's pictures.\nFigma did not render 3 images (HTTP 429)"));
eq("C5 a bad link with no engine sentence is still a bad link", BAD_LINK, plainReason("Invalid Figma URL"));
eq("C6 'Mavloper' alone is not a sentence", INTERNAL, plainReason("Mavloper hit an unexpected state"));

console.log(`\n${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
console.log("ALL PASS");
