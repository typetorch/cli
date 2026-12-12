import { describe, expect, test } from "bun:test";
import { joinLinks } from "../src/joinurl.ts";

describe("join-url", () => {
	test("a branch: the deep link, the web link and the launch data", () => {
		const links = joinLinks({ placeId: 111748482811530, branch: "dev" });
		expect(links.launchData).toBe('{"tt":{"v":1,"branch":"dev"}}');
		expect(links.deepLink).toBe(
			"roblox://experiences/start?placeId=111748482811530&launchData=%7B%22tt%22%3A%7B%22v%22%3A1%2C%22branch%22%3A%22dev%22%7D%7D",
		);
		expect(links.webLink.startsWith("https://www.roblox.com/games/start?placeId=111748482811530&launchData=%7B")).toBe(true);
		expect(JSON.parse(decodeURIComponent(links.deepLink.split("launchData=")[1]!))).toEqual({ tt: { v: 1, branch: "dev" } });
	});

	test("a pinned build", () => {
		expect(joinLinks({ placeId: 1, branch: "feature-x", asset: 123 }).launchData).toBe('{"tt":{"v":1,"branch":"feature-x","asset":123}}');
	});

	test("refuses bad input", () => {
		expect(() => joinLinks({ placeId: 1, branch: "" })).toThrow();
		expect(() => joinLinks({ placeId: 1, branch: "Bad Branch!" })).toThrow();
		expect(() => joinLinks({ placeId: 0, branch: "dev" })).toThrow();
		expect(() => joinLinks({ placeId: 1, branch: "dev", asset: -2 })).toThrow();
	});
});
