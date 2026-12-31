// Every failure the panel shows is a sentence, never a bare server code.
import { expect, test } from "bun:test";
import { errorSentence, sendError, sentence } from "../admin/src/lib/error-text.ts";
import { ApiError, jsonBody } from "../admin/src/lib/passkey-fetch.ts";

test("a server sentence stays, a code or a status becomes one", () => {
  expect(errorSentence(new ApiError("bad_request", 400, { message: "That name is taken." }))).toBe("That name is taken.");
  expect(errorSentence(new Error("unknown source id(s): acme"))).toBe("unknown source id(s): acme");
  expect(sentence("grant_conflict")).toContain("Someone changed this");
  expect(sentence("HTTP 503")).toBe("Memrain is not answering right now. Try again in a moment.");
  expect(sentence("some_new_code")).toBe("This did not work (some new code). Try again, or ask the person who runs the server.");
  expect(errorSentence(new TypeError("Failed to fetch"))).toContain("could not be reached");
  expect(errorSentence(new SyntaxError("Unexpected token '<'"))).toBe("Memrain gave an answer this page cannot read. Reload the page.");
  expect(sendError("http_404")).toBe("the other side answered with error 404");
});

// Value: protects=a web page sent in place of an answer being told as a failure; fails_when=it reads as an answer with
// nothing in it, or a refusal without JSON or a 204 throws; why_new=every reader swallowed it; seam=none
test("a good answer that is empty or no JSON is a failure, a refusal or a 204 is not", async () => {
  await expect(jsonBody(new Response("", { status: 200 }))).rejects.toBeInstanceOf(SyntaxError);
  expect(await jsonBody(new Response(null, { status: 401 }))).toEqual({});
  await expect(jsonBody(new Response("<!doctype html>", { status: 200 }))).rejects.toBeInstanceOf(SyntaxError);
  expect(await jsonBody(new Response("<h1>Bad gateway</h1>", { status: 502 }))).toEqual({});
  expect(await jsonBody(new Response(null, { status: 204 }))).toEqual({});
  expect(await jsonBody(new Response("null"))).toEqual({});
  expect(await jsonBody(new Response('{"a":1}'))).toEqual({ a: 1 });
});
