--!nonstrict
-- Cross-repo check of `typetorch keys rotate` (plans/40 item 3) against the REAL kernel: runs the kernel's
-- Signing.luau (and Settings.luau, with Settings.recheck where the kernel has it) under Lune on the exact key-asset
-- shapes of each rotation phase, with heads and settings records the CLI signed (test/kernel-rotation.test.ts writes
-- them). The kernel checkout is linked as ./kernel next to this script. Prints one JSON line: { checks, kernel }.
local fs = require("@lune/fs")
local luau = require("@lune/luau")
local process = require("@lune/process")
local serde = require("@lune/serde")
local task = require("@lune/task")

local dir = process.args[1]
local fx = serde.decode("json", fs.readFile(`{dir}/fixtures.json`))
-- Loaded with an environment, like Roblox gives it: kernel 0.5.10's Signing spawns its onKeysChanged hook with `task`.
local vendor = {
	["./vendor/ed25519/Ed25519"] = require("./kernel/src/server/vendor/ed25519/Ed25519"),
	["./vendor/ed25519/SHA256"] = require("./kernel/src/server/vendor/ed25519/SHA256"),
}
local Signing = luau.load(fs.readFile("kernel/src/server/Signing.luau"), {
	debugName = "Signing.luau",
	environment = setmetatable({
		task = task,
		require = function(path)
			return vendor[path] or error(`unexpected require {tostring(path)}`)
		end,
	}, { __index = getfenv(0) }),
})()

local checks = {}
local function check(name: string, ok: boolean)
	table.insert(checks, { name = name, ok = ok == true })
end

local clock = 0
local asset = fx.phases.before -- { publicKeys, revokedKeys, version }
local loadFails = false
local function folder(attributes)
	return { GetAttribute = function(_self, name)
		return attributes[name]
	end }
end
local function server()
	Signing._reset()
	Signing.configure({
		now = function()
			return clock
		end,
		unixNow = function()
			return 1_800_000_000 + clock
		end,
		warn = function() end,
		print = function() end,
		logEvent = function() end,
		loadKeys = function(_id, known)
			if loadFails then
				error("asset unavailable", 0)
			end
			if known ~= nil and known == asset.version then
				return { unchanged = true, version = asset.version }
			end
			return { publicKeys = asset.publicKeys, revokedKeys = asset.revokedKeys, version = asset.version }
		end,
	})
	Signing.init(folder({ KeyAssetId = 555, FallbackPublicKey = fx.fallback }))
end
-- A key asset change reaches a server: past every rate limit, then a re-read.
local function reload(reason: string?)
	clock += 700
	return Signing.refresh(reason or "periodic")
end
local function head(name: string): boolean
	return (Signing.verifyHead("prod", fx.heads[name]))
end
local function settingsOk(record): boolean
	local canonical = Signing.settingsCanonical(record.seq, record.at, record.body)
	return canonical ~= nil and (Signing.verify(canonical, record.sig, record.sigF)) == true
end

-- Signing: the phases one server lives through --------------------------------------------------------------------
asset = fx.phases.before
server()
reload("boot")
check("before: the old-key head verifies", head("old"))
check("before: a new-key head doesn't (the new key isn't trusted yet)", not head("new"))
check("before: the old-key settings verify", settingsOk(fx.settings.old))

asset = fx.phases.overlap
local read, changed = reload("hint")
check("phase 1: the overlap key asset is read and adopted", read and changed)
check("phase 1: the old-key head still verifies", head("old"))
check("phase 1: the re-signed (new-key) head verifies", head("new"))
check("phase 1: the old-key settings still verify", settingsOk(fx.settings.old))
check("phase 1: the re-signed settings verify", settingsOk(fx.settings.new))
check("phase 1: a head the attacker signed doesn't", not head("forged"))

asset = fx.phases.finished
read, changed = reload()
check("phase 2: the finished key asset is adopted", read and changed)
check("phase 2: the old-key head is refused (revoked)", not head("old"))
check("phase 2: the re-signed head verifies", head("new"))
check("phase 2: the old-key settings are refused", not settingsOk(fx.settings.old))
check("phase 2: the re-signed settings verify", settingsOk(fx.settings.new))

-- A server still on the old key list hears the re-signed head: one failed check re-reads the key asset, then it passes.
asset = fx.phases.before
server()
reload("boot")
asset = fx.phases.overlap
clock += 61
check("lagging server: the new-key head fails on the old list", not head("new"))
read, changed = Signing.refresh("failure")
check("lagging server: the failure re-read adopts the overlap list", read and changed)
check("lagging server: then the new-key head verifies", head("new"))

-- --revoke-now: straight from the old list to the finished one, before the re-signs land: the gap the two phases avoid.
asset = fx.phases.before
server()
reload("boot")
asset = fx.phases.finished
reload()
check("revoke-now: the old-key head is refused at once", not head("old"))
check("revoke-now: the old-key settings are refused at once", not settingsOk(fx.settings.old))

-- A server whose key asset never loads: only sigF (the fallback, never rotated) counts, in every phase.
asset = fx.phases.finished
loadFails = true
server()
reload("boot")
check("no key asset: the old-key head verifies by sigF", head("old"))
check("no key asset: the re-signed head verifies by sigF", head("new"))
loadFails = false

-- Settings.luau with the real Signing ------------------------------------------------------------------------------
local Constants = luau.load(fs.readFile("kernel/src/shared/Constants.luau"), { debugName = "Constants.luau" })()
local stored = nil
local reads = 0
local store = { GetAsync = function(_, key)
	assert(key == Constants.SETTINGS_KEY)
	reads += 1
	return stored
end }
local game = { GetService = function(_, name)
	if name == "ReplicatedStorage" then
		return { WaitForChild = function()
			return { WaitForChild = function()
				return "Constants"
			end }
		end }
	elseif name == "DataStoreService" then
		return { GetDataStore = function()
			return store
		end }
	elseif name == "HttpService" then
		return {
			JSONDecode = function(_, text)
				return serde.decode("json", text)
			end,
			JSONEncode = function(_, value)
				return serde.encode("json", value)
			end,
		}
	end
	error(`unexpected service {name}`)
end }
local function loadSettings()
	local env = setmetatable({
		game = game,
		task = task,
		script = { Parent = nil },
		DateTime = { fromIsoDate = function()
			return { UnixTimestamp = 0 }
		end },
		require = function(target)
			if target == "Constants" then
				return Constants
			end
			error(`unexpected require {tostring(target)}`)
		end,
	}, { __index = getfenv(0) })
	local Settings = luau.load(fs.readFile("kernel/src/server/Settings.luau"), { debugName = "Settings.luau", environment = env })()
	Settings.configure({ signing = Signing, warn = function() end, print = function() end })
	return Settings
end
local function waitFor(fn: () -> boolean): boolean
	for _ = 1, 200 do
		if fn() then
			return true
		end
		task.wait(0.01)
	end
	return fn()
end
local hasRecheck = false
do
	asset = fx.phases.before
	server()
	reload("boot")
	local Settings = loadSettings()
	hasRecheck = typeof(Settings.recheck) == "function"
	if hasRecheck then
		-- The kernel wires it this way (Kernel.server.luau: Signing.configure({ onKeysChanged = settings.recheck })).
		Signing.configure({ onKeysChanged = Settings.recheck })
	end
	stored = fx.settings.old
	Settings.refresh(0)
	check("settings: the old-key record is taken", Settings.current() ~= nil and Settings.status().seq == fx.settings.old.seq)
	asset = fx.phases.overlap
	reload("hint")
	task.wait(0.05)
	local held = Settings.status()
	check("settings phase 1: the old-key copy is kept, not flagged", Settings.current() ~= nil and held.seq == fx.settings.old.seq and held.unverified == nil)
	stored = fx.settings.new
	Settings.refresh(0)
	check("settings phase 1: the re-signed record replaces it", Settings.status().seq == fx.settings.new.seq)
	local before = reads
	asset = fx.phases.finished
	reload()
	task.wait(0.05)
	check("settings phase 2: the re-signed copy stays good (no re-read, not flagged)", Settings.status().unverified == nil and Settings.current() ~= nil and (not hasRecheck or reads == before))
	-- A booting server in phase 2 reads the re-signed record.
	local boot = loadSettings()
	boot.refresh(0)
	check("settings phase 2: a booting server takes the re-signed record", boot.current() ~= nil and boot.status().seq == fx.settings.new.seq)
	stored = fx.settings.old
	local stale = loadSettings()
	stale.refresh(0)
	check("settings phase 2: a booting server refuses an old-key record", stale.current() == nil)
end
if hasRecheck then
	-- --revoke-now with the old-key copy held: the recheck flags it (the gap the two phases avoid).
	asset = fx.phases.before
	server()
	reload("boot")
	local Settings = loadSettings()
	Signing.configure({ onKeysChanged = Settings.recheck })
	stored = fx.settings.old
	Settings.refresh(0)
	asset = fx.phases.finished
	reload()
	check("settings revoke-now: the old-key copy no longer verifies (flagged)", waitFor(function()
		return Settings.status().unverified == true
	end))
end

print(serde.encode("json", { checks = checks, recheck = hasRecheck }))
