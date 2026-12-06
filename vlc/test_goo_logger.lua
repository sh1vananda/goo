-- Run from the repository root with: lua vlc/test_goo_logger.lua
local film = "file:///C:/Films/Cure.1997.mkv"
local other = "file:///C:/Films/Pulse.2001.mkv"
local steps = {
    { "playing", 1, film, "open" },
    { "playing", 1, film, "write" },
    { "paused",  1, film, "close" },
    { "stopped" },
    { "playing", 1, film },
    { "paused",  1, film },
    { "playing", 1, film },
    { "playing", 2, film },
    { "playing", 3, "file:///C:/Music/Track.mp3" },
    { "playing", 2, film },
    { "playing", 4, other, "open" },
    { "playing", 5, film, "open" },
    { "stopped" },
}
local seconds = 1
local lines, errors = {}, {}
local finished = {}

local function timestamp(tick)
    return string.format("2026-01-01T00:00:%02dZ", tick)
end

local env = setmetatable({
    vlc = {
        config = { userdatadir = function() return "fake-vlc-directory" end },
        playlist = {
            status = function() return steps[seconds][1] end,
            current = function() return steps[seconds][2] end,
        },
        object = { input = function() return steps[seconds][3] end },
        input = { item = function()
            return { uri = function() return steps[seconds][3] end }
        end },
        msg = {
            info = function() end,
            err = function(message) errors[#errors + 1] = message end,
        },
        misc = {
            mdate = function() return seconds * 1000000 end,
            mwait = function()
                seconds = seconds + 1
                if seconds > #steps then error(finished) end
            end,
        },
    },
    os = { date = function() return timestamp(seconds) end },
    io = { open = function(path, mode)
        assert(path:match("%.goo_watch_log%.txt$"))
        assert(mode == "a")
        local failure = steps[seconds][4]
        if failure == "open" then return nil, "open failed" end
        local line
        return {
            write = function(_, record, newline)
                if failure == "write" then return nil, "write failed" end
                assert(newline == "\n")
                line = record
                return true
            end,
            close = function()
                if failure == "close" then return nil, "close failed" end
                if line then lines[#lines + 1] = line end
                return true
            end,
        }
    end },
}, { __index = _G })

local script = arg and arg[1] or "vlc/goo_logger_intf.lua"
local run
if setfenv then
    run = setfenv(assert(loadfile(script)), env)
else
    run = assert(loadfile(script, "t", env))
end
local ok, result = pcall(run)
assert(not ok and result == finished, tostring(result))

local expected = {
    timestamp(1) .. "|" .. film,
    timestamp(5) .. "|" .. film,
    timestamp(8) .. "|" .. film,
    timestamp(10) .. "|" .. film,
    timestamp(11) .. "|" .. other,
    timestamp(12) .. "|" .. film,
}
assert(#lines == #expected, string.format("Expected %d plays, got %d", #expected, #lines))
for index, line in ipairs(expected) do
    assert(lines[index] == line, "Unexpected play: " .. lines[index])
end
assert(#errors == 2, "Expected one error per write outage")
print("VLC logger replay and write recovery passed")
