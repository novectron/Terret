import { expect, it } from "vitest";
import { splitCliArgs } from "../src/cli-args.ts";

it("preserves quoted words, Windows paths, empty values and repeated options", () => {
  expect(splitCliArgs(String.raw` -c "profile=work account" -c 'name="A B"' --dir "C:\Agent Files\bin" a\ b pre'fix' "" `))
    .toEqual(["-c", "profile=work account", "-c", 'name="A B"', "--dir", "C:\\Agent Files\\bin", "a b", "prefix", ""]);
  expect(splitCliArgs(String.raw`"say \"hi\"" $HOME ;`)).toEqual(['say "hi"', "$HOME", ";"]);
  expect(splitCliArgs(String.raw`--dir "C:\Program Files\\" --unc \\server\share`))
    .toEqual(["--dir", "C:\\Program Files\\", "--unc", "\\\\server\\share"]);
  expect(splitCliArgs(" \t ")).toEqual([]);
  expect(() => splitCliArgs("--dir 'unfinished")).toThrow("unmatched quote");
});
