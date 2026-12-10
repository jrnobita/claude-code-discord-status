// claude-presence-social — mirrors the daemon's live card to your Discord profile
// through the Discord Social SDK, so the Discord desktop app doesn't need to be open.
//
// The daemon still builds the card (title, tasks, steps, agents). This program:
//   1. authorizes your Discord account once (browser OAuth), saving tokens to
//      ~/.claude-presence/social-token.json (mode 600) and refreshing them,
//   2. connects to Discord through the Social SDK,
//   3. polls GET http://127.0.0.1:<port>/presence and sends any change with
//      UpdateRichPresence (and clears it when there is no card).
//
// Config (env wins over ~/.claude-presence/config.json):
//   CLAUDE_PRESENCE_SOCIAL_APP_ID / "socialAppId"   Discord application id (default: the
//                                                   project's "Claude Code" app, so users only
//                                                   have to click Authorize)
//   CLAUDE_PRESENCE_PORT          / "daemonPort"    daemon port (default 19452)
//
// Flags: --login (force a fresh browser authorization), --logout (delete saved tokens)

#define DISCORDPP_IMPLEMENTATION
#include "discordpp.h"

#ifdef _WIN32
#define WIN32_LEAN_AND_MEAN
#define NOMINMAX
#include <winsock2.h>
#include <ws2tcpip.h>
#include <windows.h>
#include <direct.h>
#include <cstdio>
using socket_t = SOCKET;
#else
#include <arpa/inet.h>
#include <netinet/in.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <unistd.h>
using socket_t = int;
#endif

#include <atomic>
#include <chrono>
#include <csignal>
#include <cstdint>
#include <cstdlib>
#include <ctime>
#include <fstream>
#include <iostream>
#include <map>
#include <memory>
#include <optional>
#include <sstream>
#include <string>
#include <thread>
#include <vector>

namespace {

using Clock = std::chrono::steady_clock;

std::atomic<bool> g_running{true};

void log(const std::string& msg) {
  std::time_t t = std::time(nullptr);
  char buf[32];
  std::strftime(buf, sizeof buf, "%H:%M:%S", std::localtime(&t));
  std::cout << "[" << buf << "] " << msg << std::endl;
}

std::string homeDir() {
#ifdef _WIN32
  const char* h = std::getenv("USERPROFILE");
#else
  const char* h = std::getenv("HOME");
#endif
  return h ? h : ".";
}

void closeSocket(socket_t fd) {
#ifdef _WIN32
  closesocket(fd);
#else
  close(fd);
#endif
}

std::string configDir() { return homeDir() + "/.claude-presence"; }
std::string tokenPath() { return configDir() + "/social-token.json"; }

std::optional<std::string> readFile(const std::string& path) {
  std::ifstream in(path);
  if (!in) return std::nullopt;
  std::stringstream ss;
  ss << in.rdbuf();
  return ss.str();
}

// ---------------------------------------------------------------------------
// Minimal JSON reader: enough for the daemon's flat /presence object, the
// config file and the token file. Values are kept as strings (numbers as their
// text, null as nullopt).

struct Json {
  enum class Type { Null, Bool, Number, String, Object, Array } type = Type::Null;
  std::string text;                    // String / Number / Bool
  std::map<std::string, Json> object;  // Object
  std::vector<Json> array;             // Array

  const Json* get(const std::string& key) const {
    auto it = object.find(key);
    return it == object.end() ? nullptr : &it->second;
  }
  std::optional<std::string> str(const std::string& key) const {
    const Json* v = get(key);
    if (!v || (v->type != Type::String && v->type != Type::Number)) return std::nullopt;
    return v->text;
  }
  std::optional<double> num(const std::string& key) const {
    const Json* v = get(key);
    if (!v || v->type != Type::Number) return std::nullopt;
    try {
      return std::stod(v->text);
    } catch (...) {
      return std::nullopt;
    }
  }
};

class JsonParser {
 public:
  explicit JsonParser(const std::string& s) : s_(s) {}

  std::optional<Json> parse() {
    try {
      Json v = value();
      ws();
      return v;
    } catch (...) {
      return std::nullopt;
    }
  }

 private:
  const std::string& s_;
  size_t i_ = 0;

  void ws() {
    while (i_ < s_.size() && std::isspace(static_cast<unsigned char>(s_[i_]))) i_++;
  }
  char peek() {
    ws();
    if (i_ >= s_.size()) throw 1;
    return s_[i_];
  }
  void expect(char c) {
    if (peek() != c) throw 1;
    i_++;
  }

  Json value() {
    char c = peek();
    if (c == '{') return objectValue();
    if (c == '[') return arrayValue();
    if (c == '"') {
      Json j;
      j.type = Json::Type::String;
      j.text = stringValue();
      return j;
    }
    if (s_.compare(i_, 4, "null") == 0) {
      i_ += 4;
      return Json{};
    }
    if (s_.compare(i_, 4, "true") == 0 || s_.compare(i_, 5, "false") == 0) {
      Json j;
      j.type = Json::Type::Bool;
      j.text = s_[i_] == 't' ? "true" : "false";
      i_ += j.text.size();
      return j;
    }
    Json j;
    j.type = Json::Type::Number;
    size_t start = i_;
    while (i_ < s_.size() && (std::isdigit(static_cast<unsigned char>(s_[i_])) || s_[i_] == '-' ||
                              s_[i_] == '+' || s_[i_] == '.' || s_[i_] == 'e' || s_[i_] == 'E'))
      i_++;
    if (i_ == start) throw 1;
    j.text = s_.substr(start, i_ - start);
    return j;
  }

  Json objectValue() {
    Json j;
    j.type = Json::Type::Object;
    expect('{');
    if (peek() == '}') {
      i_++;
      return j;
    }
    while (true) {
      if (peek() != '"') throw 1;
      std::string key = stringValue();
      expect(':');
      j.object[key] = value();
      char c = peek();
      i_++;
      if (c == '}') break;
      if (c != ',') throw 1;
    }
    return j;
  }

  Json arrayValue() {
    Json j;
    j.type = Json::Type::Array;
    expect('[');
    if (peek() == ']') {
      i_++;
      return j;
    }
    while (true) {
      j.array.push_back(value());
      char c = peek();
      i_++;
      if (c == ']') break;
      if (c != ',') throw 1;
    }
    return j;
  }

  static void appendUtf8(std::string& out, uint32_t cp) {
    if (cp < 0x80) {
      out += static_cast<char>(cp);
    } else if (cp < 0x800) {
      out += static_cast<char>(0xC0 | (cp >> 6));
      out += static_cast<char>(0x80 | (cp & 0x3F));
    } else if (cp < 0x10000) {
      out += static_cast<char>(0xE0 | (cp >> 12));
      out += static_cast<char>(0x80 | ((cp >> 6) & 0x3F));
      out += static_cast<char>(0x80 | (cp & 0x3F));
    } else {
      out += static_cast<char>(0xF0 | (cp >> 18));
      out += static_cast<char>(0x80 | ((cp >> 12) & 0x3F));
      out += static_cast<char>(0x80 | ((cp >> 6) & 0x3F));
      out += static_cast<char>(0x80 | (cp & 0x3F));
    }
  }

  uint32_t hex4() {
    if (i_ + 4 > s_.size()) throw 1;
    uint32_t v = std::stoul(s_.substr(i_, 4), nullptr, 16);
    i_ += 4;
    return v;
  }

  std::string stringValue() {
    expect('"');
    std::string out;
    while (true) {
      if (i_ >= s_.size()) throw 1;
      char c = s_[i_++];
      if (c == '"') break;
      if (c != '\\') {
        out += c;
        continue;
      }
      if (i_ >= s_.size()) throw 1;
      char e = s_[i_++];
      switch (e) {
        case '"': out += '"'; break;
        case '\\': out += '\\'; break;
        case '/': out += '/'; break;
        case 'b': out += '\b'; break;
        case 'f': out += '\f'; break;
        case 'n': out += '\n'; break;
        case 'r': out += '\r'; break;
        case 't': out += '\t'; break;
        case 'u': {
          uint32_t cp = hex4();
          if (cp >= 0xD800 && cp <= 0xDBFF && s_.compare(i_, 2, "\\u") == 0) {
            i_ += 2;
            uint32_t lo = hex4();
            cp = 0x10000 + ((cp - 0xD800) << 10) + (lo - 0xDC00);
          }
          appendUtf8(out, cp);
          break;
        }
        default: throw 1;
      }
    }
    return out;
  }
};

std::string jsonEscape(const std::string& s) {
  std::string out;
  for (char c : s) {
    if (c == '"' || c == '\\') {
      out += '\\';
      out += c;
    } else if (static_cast<unsigned char>(c) < 0x20) {
      char buf[8];
      std::snprintf(buf, sizeof buf, "\\u%04x", c);
      out += buf;
    } else {
      out += c;
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Config and tokens

// The project's public "Claude Code" Discord app (public client, PKCE, presence scopes only)
constexpr uint64_t kDefaultAppId = 1580649677081018501ULL;

struct Config {
  uint64_t appId = kDefaultAppId;
  int port = 19452;
};

Config loadConfig() {
  Config cfg;
  if (auto raw = readFile(configDir() + "/config.json")) {
    if (auto json = JsonParser(*raw).parse()) {
      if (auto id = json->str("socialAppId")) cfg.appId = std::strtoull(id->c_str(), nullptr, 10);
      if (auto port = json->num("daemonPort")) cfg.port = static_cast<int>(*port);
    }
  }
  if (const char* id = std::getenv("CLAUDE_PRESENCE_SOCIAL_APP_ID"))
    cfg.appId = std::strtoull(id, nullptr, 10);
  if (const char* port = std::getenv("CLAUDE_PRESENCE_PORT")) cfg.port = std::atoi(port);
  return cfg;
}

struct Tokens {
  std::string access;
  std::string refresh;
  int64_t expiresAt = 0;  // unix seconds
};

std::optional<Tokens> loadTokens() {
  auto raw = readFile(tokenPath());
  if (!raw) return std::nullopt;
  auto json = JsonParser(*raw).parse();
  if (!json) return std::nullopt;
  Tokens t;
  t.access = json->str("accessToken").value_or("");
  t.refresh = json->str("refreshToken").value_or("");
  t.expiresAt = static_cast<int64_t>(json->num("expiresAt").value_or(0));
  if (t.access.empty()) return std::nullopt;
  return t;
}

void saveTokens(const Tokens& t) {
#ifdef _WIN32
  _mkdir(configDir().c_str());  // the profile folder is already private to the user
#else
  mkdir(configDir().c_str(), 0700);
#endif
  std::string tmp = tokenPath() + ".tmp";
  {
    std::ofstream out(tmp, std::ios::trunc);
    out << "{\"accessToken\":\"" << jsonEscape(t.access) << "\",\"refreshToken\":\""
        << jsonEscape(t.refresh) << "\",\"expiresAt\":" << t.expiresAt << "}\n";
  }
#ifdef _WIN32
  // rename() won't replace an existing file on Windows
  MoveFileExA(tmp.c_str(), tokenPath().c_str(), MOVEFILE_REPLACE_EXISTING);
#else
  chmod(tmp.c_str(), 0600);
  std::rename(tmp.c_str(), tokenPath().c_str());
#endif
}

// ---------------------------------------------------------------------------
// Tiny HTTP GET to the local daemon

std::optional<std::string> httpGet(int port, const std::string& path) {
  socket_t fd = socket(AF_INET, SOCK_STREAM, 0);
#ifdef _WIN32
  if (fd == INVALID_SOCKET) return std::nullopt;
  DWORD tv = 2000;
  setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, reinterpret_cast<const char*>(&tv), sizeof tv);
  setsockopt(fd, SOL_SOCKET, SO_SNDTIMEO, reinterpret_cast<const char*>(&tv), sizeof tv);
#else
  if (fd < 0) return std::nullopt;
  timeval tv{2, 0};
  setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &tv, sizeof tv);
  setsockopt(fd, SOL_SOCKET, SO_SNDTIMEO, &tv, sizeof tv);
#endif

  sockaddr_in addr{};
  addr.sin_family = AF_INET;
  addr.sin_port = htons(static_cast<uint16_t>(port));
  inet_pton(AF_INET, "127.0.0.1", &addr.sin_addr);
  if (connect(fd, reinterpret_cast<sockaddr*>(&addr), sizeof addr) != 0) {
    closeSocket(fd);
    return std::nullopt;
  }

  std::string req = "GET " + path + " HTTP/1.0\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n";
  if (send(fd, req.data(), static_cast<int>(req.size()), 0) < 0) {
    closeSocket(fd);
    return std::nullopt;
  }

  std::string resp;
  char buf[4096];
  int n;
  while ((n = static_cast<int>(recv(fd, buf, sizeof buf, 0))) > 0)
    resp.append(buf, static_cast<size_t>(n));
  closeSocket(fd);

  auto headerEnd = resp.find("\r\n\r\n");
  if (headerEnd == std::string::npos || resp.find(" 200 ") > headerEnd) return std::nullopt;
  return resp.substr(headerEnd + 4);
}

// ---------------------------------------------------------------------------
// Presence

// Discord wants 2..128 per text field, and the Social SDK counts UTF-8 bytes.
// Cut on a code point boundary and add an ellipsis; drop values that are too short.
std::optional<std::string> fitField(std::optional<std::string> value) {
  constexpr size_t kMaxBytes = 128;
  if (!value) return std::nullopt;
  const std::string& v = *value;
  if (v.size() < 2) return std::nullopt;
  if (v.size() <= kMaxBytes) return v;
  size_t cut = kMaxBytes - 3;  // room for the 3-byte ellipsis
  while (cut > 0 && (static_cast<unsigned char>(v[cut]) & 0xC0) == 0x80) cut--;
  return v.substr(0, cut) + "\u2026";
}

discordpp::Activity toActivity(const Json& a) {
  discordpp::Activity activity;
  activity.SetType(discordpp::ActivityTypes::Playing);
  if (auto v = fitField(a.str("details"))) activity.SetDetails(*v);
  if (auto v = fitField(a.str("state"))) activity.SetState(*v);
  if (auto v = fitField(a.str("name"))) activity.SetName(*v);

  if (const Json* buttons = a.get("buttons"); buttons && buttons->type == Json::Type::Array) {
    for (size_t i = 0; i < buttons->array.size() && i < 2; i++) {
      const Json& b = buttons->array[i];
      auto label = fitField(b.str("label"));
      auto url = b.str("url");
      if (!label || !url || url->rfind("https://", 0) != 0) continue;
      discordpp::ActivityButton button;
      button.SetLabel(label->size() > 32 ? label->substr(0, 32) : *label);
      button.SetUrl(*url);
      activity.AddButton(button);
    }
  }

  if (auto start = a.num("startTimestamp")) {
    discordpp::ActivityTimestamps ts;
    ts.SetStart(static_cast<uint64_t>(*start / 1000));  // daemon sends ms; SDK takes seconds
    activity.SetTimestamps(ts);
  }

  discordpp::ActivityAssets assets;
  if (auto v = fitField(a.str("largeImageKey"))) assets.SetLargeImage(*v);
  if (auto v = fitField(a.str("largeImageText"))) assets.SetLargeText(*v);
  if (auto v = fitField(a.str("smallImageKey"))) assets.SetSmallImage(*v);
  if (auto v = fitField(a.str("smallImageText"))) assets.SetSmallText(*v);
  activity.SetAssets(assets);

  if (auto t = a.num("statusDisplayType")) {
    if (*t == 1) activity.SetStatusDisplayType(discordpp::StatusDisplayTypes::State);
    if (*t == 2) activity.SetStatusDisplayType(discordpp::StatusDisplayTypes::Details);
  }
  return activity;
}

class Bridge {
 public:
  explicit Bridge(Config cfg) : cfg_(cfg), client_(std::make_shared<discordpp::Client>()) {}

  int run(bool forceLogin) {
    const bool verbose = std::getenv("CLAUDE_PRESENCE_SOCIAL_VERBOSE") != nullptr;
    const auto minSeverity =
        verbose ? discordpp::LoggingSeverity::Info : discordpp::LoggingSeverity::Warning;
    client_->AddLogCallback(
        [minSeverity](std::string message, discordpp::LoggingSeverity severity) {
          if (severity >= minSeverity) log("sdk: " + message);
        },
        minSeverity);

    client_->SetStatusChangedCallback(
        [this](discordpp::Client::Status status, discordpp::Client::Error error, int32_t detail) {
          log("status: " + discordpp::Client::StatusToString(status));
          if (status == discordpp::Client::Status::Ready) {
            ready_ = true;
            lastSent_.clear();  // resend the current card
          } else {
            ready_ = false;
          }
          if (error != discordpp::Client::Error::None) {
            log("error: " + discordpp::Client::ErrorToString(error) + " (" + std::to_string(detail) +
                ")");
          }
          if (status == discordpp::Client::Status::Disconnected && g_running && haveToken_) {
            reconnectAt_ = Clock::now() + std::chrono::seconds(10);
          }
        });

    client_->SetTokenExpirationCallback([this]() {
      log("token expiring, refreshing");
      refresh();
    });

    auto saved = forceLogin ? std::nullopt : loadTokens();
    if (!saved) {
      authorize();
    } else if (saved->expiresAt != 0 && saved->expiresAt - std::time(nullptr) < 3600) {
      tokens_ = *saved;
      refresh();
    } else {
      tokens_ = *saved;
      useToken();
    }

    auto nextPoll = Clock::now();
    while (g_running) {
      discordpp::RunCallbacks();
      auto now = Clock::now();
      if (reconnectAt_ && now >= *reconnectAt_) {
        reconnectAt_.reset();
        log("reconnecting");
        client_->Connect();
      }
      if (ready_ && now >= nextPoll) {
        nextPoll = now + std::chrono::seconds(2);
        poll();
      }
      std::this_thread::sleep_for(std::chrono::milliseconds(10));
    }

    if (ready_) {
      log("clearing presence");
      client_->ClearRichPresence();
      for (int i = 0; i < 50; i++) {  // let the clear go out
        discordpp::RunCallbacks();
        std::this_thread::sleep_for(std::chrono::milliseconds(10));
      }
    }
    client_->Disconnect();
    return 0;
  }

 private:
  Config cfg_;
  std::shared_ptr<discordpp::Client> client_;
  Tokens tokens_;
  bool ready_ = false;
  bool haveToken_ = false;
  std::optional<Clock::time_point> reconnectAt_;
  std::string lastSent_;
  int failures_ = 0;

  void authorize() {
    log("opening your browser to authorize Discord...");
    auto verifier = client_->CreateAuthorizationCodeVerifier();
    discordpp::AuthorizationArgs args{};
    args.SetClientId(cfg_.appId);
    args.SetScopes(discordpp::Client::GetDefaultPresenceScopes());
    args.SetCodeChallenge(verifier.Challenge());
    client_->Authorize(args, [this, verifier](discordpp::ClientResult result, std::string code,
                                              std::string redirectUri) {
      if (!result.Successful()) {
        log("authorization failed: " + result.Error());
        g_running = false;
        return;
      }
      client_->GetToken(cfg_.appId, code, verifier.Verifier(), redirectUri,
                        [this](discordpp::ClientResult result, std::string accessToken,
                               std::string refreshToken, discordpp::AuthorizationTokenType,
                               int32_t expiresIn, std::string) {
                          if (!result.Successful()) {
                            log("token exchange failed: " + result.Error());
                            g_running = false;
                            return;
                          }
                          storeTokens(accessToken, refreshToken, expiresIn);
                          log("authorized, tokens saved");
                          useToken();
                        });
    });
  }

  void refresh() {
    if (tokens_.refresh.empty()) {
      authorize();
      return;
    }
    client_->RefreshToken(cfg_.appId, tokens_.refresh,
                          [this](discordpp::ClientResult result, std::string accessToken,
                                 std::string refreshToken, discordpp::AuthorizationTokenType,
                                 int32_t expiresIn, std::string) {
                            if (!result.Successful()) {
                              log("refresh failed (" + result.Error() + "), re-authorizing");
                              authorize();
                              return;
                            }
                            storeTokens(accessToken, refreshToken, expiresIn);
                            useToken();
                          });
  }

  void storeTokens(const std::string& access, const std::string& refresh, int32_t expiresIn) {
    tokens_.access = access;
    if (!refresh.empty()) tokens_.refresh = refresh;
    tokens_.expiresAt = std::time(nullptr) + expiresIn;
    saveTokens(tokens_);
  }

  void useToken() {
    client_->UpdateToken(discordpp::AuthorizationTokenType::Bearer, tokens_.access,
                         [this](discordpp::ClientResult result) {
                           if (!result.Successful()) {
                             log("token rejected (" + result.Error() + "), refreshing");
                             refresh();
                             return;
                           }
                           haveToken_ = true;
                           client_->Connect();
                         });
  }

  void poll() {
    auto body = httpGet(cfg_.port, "/presence");
    if (!body) {
      if (++failures_ == 3) {
        log("daemon not reachable, clearing presence");
        client_->ClearRichPresence();
        lastSent_.clear();
      }
      return;
    }
    failures_ = 0;
    if (*body == lastSent_) return;

    auto json = JsonParser(*body).parse();
    if (!json) return;
    const Json* activity = json->get("activity");
    lastSent_ = *body;

    if (!activity || activity->type != Json::Type::Object) {
      log("no active session, clearing presence");
      client_->ClearRichPresence();
      return;
    }

    std::string summary = activity->str("details").value_or("") + " | " +
                          activity->str("state").value_or("");
    client_->UpdateRichPresence(toActivity(*activity), [summary](discordpp::ClientResult result) {
      if (result.Successful()) {
        log("presence: " + summary);
      } else {
        log("presence update failed: " + result.Error());
      }
    });
  }
};

}  // namespace

#ifdef _WIN32
// Windows build runs without a console window (GUI subsystem), so set up what launchd
// does on macOS: send output to ~/.claude-presence/social.log and allow one copy only.
bool windowsSetup() {
  static HANDLE mutex = CreateMutexA(nullptr, TRUE, "Local\\claude-presence-social");
  if (GetLastError() == ERROR_ALREADY_EXISTS) return false;
  HANDLE out = GetStdHandle(STD_OUTPUT_HANDLE);
  if (out == nullptr || out == INVALID_HANDLE_VALUE) {
    _mkdir(configDir().c_str());
    std::string logPath = configDir() + "\\social.log";
    if (std::ifstream in{logPath, std::ios::ate}; in && in.tellg() > 5 * 1024 * 1024)
      std::remove(logPath.c_str());  // keep the log from growing forever
    std::freopen(logPath.c_str(), "a", stdout);
    std::freopen(logPath.c_str(), "a", stderr);
  }
  WSADATA wsa;
  WSAStartup(MAKEWORD(2, 2), &wsa);
  return true;
}
#endif

int main(int argc, char** argv) {
#ifdef _WIN32
  if (!windowsSetup()) return 0;  // already running
#endif
  bool forceLogin = false;
  for (int i = 1; i < argc; i++) {
    std::string arg = argv[i];
    if (arg == "--login") forceLogin = true;
    if (arg == "--logout") {
      std::remove(tokenPath().c_str());
      log("saved tokens deleted");
      return 0;
    }
  }

  Config cfg = loadConfig();
  if (cfg.appId == 0) {
    std::cerr << "Set your Discord application id: CLAUDE_PRESENCE_SOCIAL_APP_ID=<id> or\n"
                 "\"socialAppId\": \"<id>\" in ~/.claude-presence/config.json\n";
    return 1;
  }

  std::signal(SIGINT, [](int) { g_running = false; });
  std::signal(SIGTERM, [](int) { g_running = false; });

  log("app " + std::to_string(cfg.appId) + ", daemon port " + std::to_string(cfg.port));
  Bridge bridge(cfg);
  return bridge.run(forceLogin);
}

#ifdef _WIN32
int WINAPI WinMain(HINSTANCE, HINSTANCE, LPSTR, int) { return main(__argc, __argv); }
#endif
