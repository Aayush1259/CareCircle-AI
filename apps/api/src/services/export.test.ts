import { expect, it } from "vitest";
import { exportService } from "./export";

it.each(['=HYPERLINK("http://evil.example")', "+1+1", "-1+1", "@SUM(A1)", "\t=1+1", " =1+1"])(
  "stops %j from running as a formula in Excel",
  (note) => {
    expect(exportService.buildCsv([{ note }]).split("\n")[1].startsWith(`"'`)).toBe(true);
  },
);

it("leaves normal values alone", () => {
  expect(exportService.buildCsv([{ note: 'Said "fine"', change: -2, low: "-3.5" }])).toBe('note,change,low\n"Said ""fine""","-2","-3.5"');
});
