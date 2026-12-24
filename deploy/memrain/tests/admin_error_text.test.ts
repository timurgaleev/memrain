// Every failure the panel shows is a sentence, never a bare server code.
import { expect, test } from "bun:test";
import { errorSentence, sendError, sentence } from "../admin/src/lib/error-text.ts";
import { ApiError } from "../admin/src/lib/passkey-fetch.ts";

test("a server sentence stays, a code or a status becomes one", () => {
  expect(errorSentence(new ApiError("bad_request", 400, { message: "That name is taken." }))).toBe("That name is taken.");
  expect(errorSentence(new Error("unknown source id(s): acme"))).toBe("unknown source id(s): acme");
  expect(sentence("grant_conflict")).toContain("Someone changed this");
  expect(sentence("HTTP 503")).toBe("Memrain is not answering right now. Try again in a moment.");
  expect(sentence("some_new_code")).toBe("This did not work (some new code). Try again, or ask the person who runs the server.");
  expect(errorSentence(new TypeError("Failed to fetch"))).toContain("could not be reached");
  expect(sendError("http_404")).toBe("the other side answered with error 404");
});
