-- Goo Logger: VLC Lua interface script that logs played media automatically.
-- Place in: %APPDATA%\vlc\lua\intf\goo_logger_intf.lua
-- Configure: lua-intf=goo_logger_intf and extraintf=luaintf in vlcrc

-- Configuration
local LOG_PATH = nil  -- nil = auto-detect, or set a fixed path like "C:\\logs\\vlc_watch.txt"
local POLL_INTERVAL_US = 1000000  -- 1 second in microseconds

-- State
local active_uri, active_item_id
local pending = {}
local first_pending, last_pending = 1, 0
local write_failed = false

-- Utility functions
local function get_log_path()
    if LOG_PATH and LOG_PATH ~= "" then
        return LOG_PATH
    end
    
    -- Try to get VLC's user data directory
    if vlc.config and vlc.config.userdatadir then
        local ok, userdir = pcall(vlc.config.userdatadir)
        if ok and userdir and userdir ~= "" then
            local sep = package.config:sub(1, 1)
            if userdir:sub(-1) ~= sep then
                userdir = userdir .. sep
            end
            return userdir .. ".goo_watch_log.txt"
        end
    end
    
    -- Fallback to APPDATA or HOME
    local base = os.getenv("APPDATA") or os.getenv("HOME") or "."
    local sep = package.config:sub(1, 1)
    if base:sub(-1) ~= sep then
        base = base .. sep
    end
    return base .. ".goo_watch_log.txt"
end

local log_path = get_log_path()

local function write_log(line)
    local file, err = io.open(log_path, "a")
    if not file then
        return nil, err
    end
    local written, write_error = file:write(line, "\n")
    local closed, close_error = file:close()
    if not written then
        return nil, write_error
    end
    return closed, close_error
end

local function get_current_uri()
    local item = vlc.input.item()
    if not item then
        return nil
    end
    
    local uri = item:uri()
    if not uri or uri == "" then
        return nil
    end
    
    -- Decode URI if possible
    if vlc.strings and vlc.strings.decode_uri then
        local ok, decoded = pcall(vlc.strings.decode_uri, uri)
        if ok and decoded and decoded ~= "" then
            return decoded
        end
    end
    
    return uri
end

local VIDEO_EXTENSIONS = {
    mkv = true, mp4 = true, avi = true, mov = true,
    wmv = true, m4v = true, webm = true, flv = true,
    ts = true, m2ts = true, iso = true, vob = true,
    mpg = true, mpeg = true
}

local function is_video_media(uri)
    if not uri or uri == "" then
        return false
    end
    -- Direct optical disc playback (DVD / BluRay)
    if uri:match("^dvd://") or uri:match("^bluray://") or uri:match("^vcd://") then
        return true
    end
    -- Check file extension
    local ext = uri:match("%.([%w]+)$")
    if ext then
        return VIDEO_EXTENSIONS[ext:lower()] == true
    end
    return false
end

local function observe_playback()
    local status = vlc.playlist.status()
    if status == "stopped" then
        active_uri, active_item_id = nil, nil
        return
    end
    if status ~= "playing" or not vlc.object.input() then
        return
    end
    
    local uri = get_current_uri()
    if not uri then
        return
    end
    
    local item_id = vlc.playlist.current()
    if uri == active_uri and item_id == active_item_id then
        return
    end
    active_uri, active_item_id = uri, item_id

    if uri:match("^vlc://") or not is_video_media(uri) then
        return
    end

    local timestamp = os.date("!%Y-%m-%dT%H:%M:%SZ")
    last_pending = last_pending + 1
    pending[last_pending] = { uri = uri, line = timestamp .. "|" .. uri }
end

local function poll_playback()
    observe_playback()
    while first_pending <= last_pending do
        local play = pending[first_pending]
        local saved, err = write_log(play.line)
        if not saved then
            if not write_failed then
                vlc.msg.err("goo_logger_intf: cannot append to " .. log_path .. ": " .. tostring(err) .. "; will retry")
            end
            write_failed = true
            return
        end
        write_failed = false
        pending[first_pending] = nil
        first_pending = first_pending + 1
        vlc.msg.info("goo_logger_intf: logged " .. play.uri)
    end
    first_pending, last_pending = 1, 0
end

vlc.msg.info("goo_logger_intf: watching playback; log path = " .. log_path)
while true do
    local ok, err = pcall(poll_playback)
    if not ok then
        vlc.msg.err("goo_logger_intf: error while polling playback: " .. tostring(err))
    end
    vlc.misc.mwait(vlc.misc.mdate() + POLL_INTERVAL_US)
end
