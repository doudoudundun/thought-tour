import { describe, expect, it } from "vitest";
import { cssTranslateToSvgTransform } from "./exportGraphImage.js";

describe("exportGraphImage", () => {
  it("converts CSS translate(Xpx, Ypx) transforms into standard SVG translate(X, Y)", () => {
    expect(cssTranslateToSvgTransform("translate(120px, 45.5px)")).toBe("translate(120, 45.5)");
    expect(cssTranslateToSvgTransform("translate(-14px, 0px)")).toBe("translate(-14, 0)");
    expect(cssTranslateToSvgTransform("scale(1.2)")).toBeNull();
  });
});
