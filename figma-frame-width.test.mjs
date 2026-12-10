// 10 DEC: the owner's retina rule. The frame a link points at is accepted at
// 500 to 800px (an email) or 1200 to 1600px (an email drawn at double size,
// which the engine builds at half size). 801 to 1199 stays refused, and the
// refusal states the width found and the ranges accepted.
// Run: node figma-frame-width.test.mjs
import { locateEmailFrame } from "./figma-parser.js";
import { plainReason, BAD_LINK } from "./order-words.js";
import { retinaFrameEngines, retinaFrameAllowed, decideEngineRoute } from "./engine-test-route.js";
import { readFileSync } from "node:fs";

let pass = 0, fail = 0;
function eq(name, expected, actual) {
  if (expected === actual) { pass++; console.log("PASS " + name); }
  else { fail++; console.log("FAIL " + name + "\n  expected: " + expected + "\n  actual:   " + actual); }
}
const frame = (w, h = 3644, name = "Winback", type = "FRAME") =>
  ({ id: "1:2", type, name, visible: true, absoluteBoundingBox: { x: 0, y: 0, width: w, height: h }, children: [] });
function outcome(node) {
  try { return "accepted " + locateEmailFrame(node).id; } catch (e) { return "refused: " + e.message; }
}
// server.js:3303-3306, the handler's user-error test, copied as written.
const isUserError = (msg) => /Figma URL|Figma frame|Figma node|email-shaped|email design frame|Right-click|Copy link/i.test(msg);

// The case that failed: FW-WINBACK-33, node 1:2, 1503 x 3644.
eq("R1 a 1503px frame (Winback) is accepted", "accepted 1:2", outcome(frame(1503)));
eq("R2 1200px, the bottom of the retina range, is accepted", "accepted 1:2", outcome(frame(1200)));
eq("R3 1600px, the top of the retina range, is accepted", "accepted 1:2", outcome(frame(1600)));
eq("R4 a 1503px COMPONENT is accepted", "accepted 1:2", outcome(frame(1503, 3644, "Winback", "COMPONENT")));

// Known-absent controls: what must still be refused or unchanged.
eq("C1 a 900px frame is still refused", true, outcome(frame(900)).startsWith("refused: "));
eq("C2 1199px is still refused", true, outcome(frame(1199)).startsWith("refused: "));
eq("C3 801px is still refused", true, outcome(frame(801)).startsWith("refused: "));
eq("C4 1601px is still refused", true, outcome(frame(1601)).startsWith("refused: "));
eq("C5 a 600px frame is still accepted", "accepted 1:2", outcome(frame(600)));
eq("C6 a 1503px frame 200px tall is still refused as too short", true, /too short/.test(outcome(frame(1503, 200))));
eq("C7 a TEXT node keeps its own refusal", true, /points to a TEXT \("Winback"\), not an email design frame/.test(outcome(frame(1503, 3644, "Winback", "TEXT"))));

// The refusal sentence: states the width found and the accepted ranges.
const r900 = outcome(frame(900)).slice("refused: ".length);
eq("W1 the refusal names the width found", true, r900.includes("900px wide"));
eq("W2 the refusal names both accepted ranges", true, r900.includes("500 to 800px") && r900.includes("1200 to 1600px"));
eq("W3 the refusal no longer says a frame is not an email design frame", false, /not an email design frame/.test(r900));
eq("W4 the handler still treats it as a user error (400, Invalid Figma URL)", true, isUserError(r900));
eq("W5 the client still reads the wrong-frame sentence", BAD_LINK, plainReason("Invalid Figma URL: " + r900));
eq("W6 no em dash in the refusal", false, r900.includes("\u2014"));

// The guard: RETINA_FRAME_ENGINES decides which engines may build a retina frame.
eq("G1 unset: no engine", "[]", JSON.stringify(retinaFrameEngines({})));
eq("G2 a list, trimmed and lower-cased", '["topaz-33","main"]', JSON.stringify(retinaFrameEngines({ RETINA_FRAME_ENGINES: " TOPAZ-33 , main ," })));
const MAIN = "https://engine-f6n4shfhqq-el.a.run.app";
const owner = async () => true, notOwner = async () => false;
const route = (orderId, isOwner = owner, raw = "FW-=topaz-33") => decideEngineRoute({ raw, mainUrl: MAIN, orderId, isOwner });
const allowed = async (orderId, engines, isOwner, raw) => retinaFrameAllowed(await route(orderId, isOwner, raw), retinaFrameEngines({ RETINA_FRAME_ENGINES: engines }));
eq("G3 FW-WINBACK-33 by an owner, list topaz-33: allowed", true, await allowed("FW-WINBACK-33", "topaz-33"));
eq("G4 a client order (not prefixed), list topaz-33: REFUSED (production unchanged)", false, await allowed("CLIENT-0001", "topaz-33"));
eq("G5 a client order, setting unset: refused", false, await allowed("CLIENT-0001", ""));
eq("G6 FW- order by a non-owner goes to main: refused", false, await allowed("FW-WINBACK-33", "topaz-33", notOwner));
eq("G7 FW- order, setting unset: refused", false, await allowed("FW-WINBACK-33", ""));
eq("G8 after TOPAZ-33 reaches 100 percent: \"topaz-33,main\" opens a client order", true, await allowed("CLIENT-0001", "topaz-33,main"));
eq("G9 revert to TOPAZ-32: \"topaz-33\" alone closes it again", false, await allowed("CLIENT-0001", "topaz-33"));
eq("G10 the route names another tag (topaz-34) not in the list: refused", false, await allowed("FW-WINBACK-33", "topaz-33", owner, "FW-=topaz-34"));
eq("G11 a routed order that fails closed is never allowed", false,
  retinaFrameAllowed({ routed: true, tag: "topaz-33", error: "not sent" }, ["topaz-33"]));

// Wiring: the handler takes the guard for a retina frame only, with the same
// route inputs as the dispatch, and before the parse is logged complete.
const srv = readFileSync(new URL("./server.js", import.meta.url), "utf8").replace(/\r\n/g, "\n");
const at = srv.indexOf("if (isRetinaEmailWidth(sourceFrame.width)) {");
eq("S1 the guard is in the order handler", true, at > 0);
eq("S2 it runs after the order id is resolved and before 'Figma parse complete'", true,
  at > srv.indexOf("const orderId = bodyOrderId") && at < srv.indexOf('log("info", "Figma parse complete"'));
eq("S3 it refuses as the handler's user error does (400, Invalid Figma URL)", true,
  /retinaFrameAllowed\(retinaRoute, retinaFrameEngines\(process\.env\)\)[\s\S]{0,1200}res\.status\(400\)\.json\(\{ error: "Invalid Figma URL", details/.test(srv.slice(at, at + 2600)));
eq("S4 the dispatch route below is unchanged (still decided with ENGINE_TEST_ROUTE)", true, srv.includes("const engineRoute = await decideEngineRoute({"));
const retinaRefusal = 'The pasted Figma URL points to a frame ("Winback") 1503px wide, drawn at double size. The main engine this order goes to builds email frames 500 to 800px wide only. In Figma, right-click a 500 to 800px email frame and Copy link to selection.';
eq("S5 the refusal text appears in the handler", true, srv.includes("drawn at double size. ` +") && srv.includes("builds email frames 500 to 800px wide only."));
eq("S6 a client reads the wrong-frame sentence for it", BAD_LINK, plainReason("Invalid Figma URL: " + retinaRefusal));

console.log(`\n${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
console.log("ALL PASS");
