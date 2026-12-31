import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import nodeTest from "node:test";
import { watchSwiftActorDiagnostics } from "../../lib/helper-build.mjs";

nodeTest("Swift diagnostic scanning keeps the first marker across stream chunks", async (t) => {
  for (const channel of ["stdout", "stderr"]) {
    await t.test(channel, () => {
      const stdout = new PassThrough();
      const stderr = new PassThrough();
      const readDiagnostic = watchSwiftActorDiagnostics({ stdout, stderr });
      const [output, other] = channel === "stdout" ? [stdout, stderr] : [stderr, stdout];
      other.write("ActorIsolatedCall is a Swift diagnostic name, not a diagnostic.\n");
      assert.equal(readDiagnostic(), undefined);

      const prefix = "Fixture.swift:8:5: warning: call to main actor-isolated function [#Actor";
      const suffix = "IsolatedCall]";
      output.write(prefix);
      assert.equal(readDiagnostic(), undefined);
      output.end(`${suffix}\n`);
      other.end("Other.swift:1:1: warning: a later diagnostic [#ActorIsolatedCall]\n");
      assert.equal(readDiagnostic(), `${prefix}${suffix}`);
    });
  }
});
