#pragma once
// Single-header C++17+ runtime tracer for Runtime Visualizer.
// Zero external dependencies. Works on Linux, macOS, and Windows.

#include <atomic>
#include <chrono>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <exception>
#include <map>
#include <mutex>
#include <sstream>
#include <string>
#include <utility>
#include <vector>

#if defined(_WIN32)
#include <io.h>
#define RV_WRITE _write
#else
#include <fcntl.h>
#include <unistd.h>
#define RV_WRITE ::write
#endif

namespace rv {

namespace detail {

inline std::string normalize_path(const char* raw) {
    std::string s = raw ? raw : "";
    for (char& c : s) {
        if (c == '\\') c = '/';
    }
    const char* root_env = std::getenv("RV_ROOT");
    if (root_env && *root_env) {
        std::string root = root_env;
        for (char& c : root) {
            if (c == '\\') c = '/';
        }
        if (!root.empty() && root.back() != '/') root.push_back('/');
        if (s.rfind(root, 0) == 0) {
            return s.substr(root.size());
        }
    }
    return s;
}

inline void append_json_string(std::string& dst, const std::string& s) {
    dst.push_back('"');
    for (unsigned char c : s) {
        switch (c) {
            case '"': dst += "\\\""; break;
            case '\\': dst += "\\\\"; break;
            case '\n': dst += "\\n"; break;
            case '\r': dst += "\\r"; break;
            case '\t': dst += "\\t"; break;
            default:
                if (c < 0x20) {
                    static const char hex[] = "0123456789abcdef";
                    dst += "\\u00";
                    dst.push_back(hex[c >> 4]);
                    dst.push_back(hex[c & 0xf]);
                } else {
                    dst.push_back(static_cast<char>(c));
                }
        }
    }
    dst.push_back('"');
}

struct Sink {
    std::mutex mu;
    std::FILE* file = nullptr;
    int raw_fd = -1;
    bool owns_file = false;
    std::string buf;
    std::chrono::steady_clock::time_point start = std::chrono::steady_clock::now();
    std::chrono::steady_clock::time_point last_flush = start;
    std::size_t max_depth = 0;
    std::vector<std::string> excludes;
    std::atomic<unsigned long long> next_id{1};

    Sink() {
        buf.reserve(65536);
        if (const char* md = std::getenv("RV_MAX_DEPTH"); md && *md) {
            int n = std::atoi(md);
            if (n > 0) max_depth = static_cast<std::size_t>(n);
        }
        if (const char* ex = std::getenv("RV_EXCLUDE"); ex && *ex) {
            std::istringstream iss(ex);
            std::string item;
            while (std::getline(iss, item)) {
                if (!item.empty()) excludes.push_back(item);
            }
        }
        if (const char* path = std::getenv("RV_FILE"); path && *path) {
            file = std::fopen(path, "ab");
            owns_file = (file != nullptr);
        } else if (const char* fd_str = std::getenv("RV_FD"); fd_str && *fd_str) {
            raw_fd = std::atoi(fd_str);
        }
        std::atexit([]() { Sink::instance().flush(); });
    }

    static Sink& instance() {
        static Sink s;
        return s;
    }

    bool active() const { return file != nullptr || raw_fd >= 0; }

    bool is_excluded(const std::string& name, const std::string& path) const {
        for (const auto& pat : excludes) {
            if (name.find(pat) != std::string::npos || path.find(pat) != std::string::npos) {
                return true;
            }
        }
        return false;
    }

    long long micros() const {
        return std::chrono::duration_cast<std::chrono::microseconds>(
                   std::chrono::steady_clock::now() - start)
            .count();
    }

    void flush_locked() {
        if (buf.empty()) return;
        if (file) {
            std::fwrite(buf.data(), 1, buf.size(), file);
            std::fflush(file);
        } else if (raw_fd >= 0) {
            const char* p = buf.data();
            std::size_t rem = buf.size();
            while (rem > 0) {
                auto n = RV_WRITE(raw_fd, p, static_cast<unsigned int>(rem));
                if (n <= 0) break;
                p += n;
                rem -= static_cast<std::size_t>(n);
            }
        }
        buf.clear();
        last_flush = std::chrono::steady_clock::now();
    }

    void write_line_locked(const std::string& line, bool urgent) {
        if (!active()) return;
        buf.append(line);
        auto now = std::chrono::steady_clock::now();
        if (urgent || buf.size() >= 32768 ||
            std::chrono::duration_cast<std::chrono::milliseconds>(now - last_flush).count() >= 5) {
            flush_locked();
        }
    }

    void flush() {
        std::lock_guard<std::mutex> lock(mu);
        flush_locked();
    }

    bool set_file(const std::string& path) {
        std::lock_guard<std::mutex> lock(mu);
        flush_locked();
        if (owns_file && file) std::fclose(file);
        file = std::fopen(path.c_str(), "wb");
        raw_fd = -1;
        owns_file = (file != nullptr);
        return owns_file;
    }
};

inline std::vector<unsigned long long>& thread_stack() {
    thread_local std::vector<unsigned long long> stack;
    return stack;
}

}  // namespace detail

template <typename T>
inline std::string preview(const T& value) {
    std::ostringstream oss;
    oss << value;
    std::string s = oss.str();
    if (s.size() > 180) {
        s.resize(177);
        s += "...";
    }
    return s;
}

inline std::string preview(const std::string& value) {
    if (value.size() > 90) return "\"" + value.substr(0, 90) + "...\"";
    return "\"" + value + "\"";
}

inline std::string preview(const char* value) {
    return preview(std::string(value ? value : ""));
}

inline std::string preview(bool value) { return value ? "true" : "false"; }

inline bool init_file(const std::string& path) { return detail::Sink::instance().set_file(path); }
inline void flush() { detail::Sink::instance().flush(); }

class Span {
public:
    Span(std::string name, const char* kind, const char* file, int line,
         std::map<std::string, std::string> args = {})
        : name_(std::move(name)),
          before_(std::move(args)),
          uncaught_on_enter_(std::uncaught_exceptions()) {
        auto& sink = detail::Sink::instance();
        auto& stack = detail::thread_stack();
        std::string rel = detail::normalize_path(file);
        if ((sink.max_depth && stack.size() + 1 > sink.max_depth) ||
            (!sink.excludes.empty() && sink.is_excluded(name_, rel))) {
            skipped_ = true;
            return;
        }
        id_ = sink.next_id.fetch_add(1, std::memory_order_relaxed);
        unsigned long long parent = stack.empty() ? 0 : stack.back();
        stack.push_back(id_);

        std::string out;
        out.reserve(256);
        out += "{\"id\":" + std::to_string(id_) + ",\"parent\":" + std::to_string(parent) + ",\"name\":";
        detail::append_json_string(out, name_);
        out += ",\"kind\":";
        detail::append_json_string(out, kind);
        out += ",\"file\":";
        detail::append_json_string(out, rel);
        out += ",\"line\":" + std::to_string(line) + ",\"args\":{";
        bool first = true;
        for (const auto& kv : before_) {
            if (!first) out.push_back(',');
            first = false;
            detail::append_json_string(out, kv.first);
            out.push_back(':');
            detail::append_json_string(out, kv.second);
        }
        std::lock_guard<std::mutex> lock(sink.mu);
        out += "},\"t\":" + std::to_string(sink.micros()) + "}\n";
        sink.write_line_locked(out, id_ <= 16);
    }

    Span(const Span&) = delete;
    Span& operator=(const Span&) = delete;

    template <typename T>
    void after(const std::string& key, const T& value) {
        if (!skipped_) after_[key] = preview(value);
    }

    template <typename T>
    T& set_result(T& value) {
        if (!skipped_) {
            result_ = preview(value);
            has_result_ = true;
        }
        return value;
    }

    template <typename T>
    T set_result(const T& value) {
        if (!skipped_) {
            result_ = preview(value);
            has_result_ = true;
        }
        return value;
    }

    void set_error(std::string message) {
        if (!skipped_) {
            error_ = true;
            result_ = std::move(message);
            has_result_ = true;
        }
    }

    ~Span() {
        if (skipped_) return;
        auto& stack = detail::thread_stack();
        for (auto it = stack.rbegin(); it != stack.rend(); ++it) {
            if (*it == id_) {
                stack.erase(std::next(it).base());
                break;
            }
        }
        bool unwinding = std::uncaught_exceptions() > uncaught_on_enter_;
        bool err = error_ || unwinding;
        std::string res = has_result_ ? result_ : (unwinding ? "exception" : "void");

        std::string out;
        out.reserve(256);
        out += "{\"id\":" + std::to_string(id_) + ",\"changes\":{";
        bool first = true;
        for (const auto& kv : after_) {
            auto it = before_.find(kv.first);
            if (it == before_.end() || it->second != kv.second) {
                if (!first) out.push_back(',');
                first = false;
                detail::append_json_string(out, kv.first);
                out += ":[";
                if (it != before_.end()) detail::append_json_string(out, it->second);
                else out += "null";
                out.push_back(',');
                detail::append_json_string(out, kv.second);
                out.push_back(']');
            }
        }
        out += "},\"result\":";
        detail::append_json_string(out, res);
        out += err ? ",\"error\":true,\"t\":" : ",\"error\":false,\"t\":";
        auto& sink = detail::Sink::instance();
        std::lock_guard<std::mutex> lock(sink.mu);
        out += std::to_string(sink.micros()) + "}\n";
        sink.write_line_locked(out, id_ <= 16 || stack.empty() || err);
    }

private:
    std::string name_;
    unsigned long long id_ = 0;
    std::map<std::string, std::string> before_;
    std::map<std::string, std::string> after_;
    std::string result_;
    bool has_result_ = false;
    bool error_ = false;
    bool skipped_ = false;
    int uncaught_on_enter_ = 0;
};

}  // namespace rv

#define RV_CONCAT_IMPL(a, b) a##b
#define RV_CONCAT(a, b) RV_CONCAT_IMPL(a, b)

#define RV_TRACE() ::rv::Span RV_CONCAT(__rv_span_, __LINE__)(__func__, "function", __FILE__, __LINE__)
#define RV_TRACE_FN(name, ...) ::rv::Span __rv_span(name, "function", __FILE__, __LINE__, ##__VA_ARGS__)
#define RV_TRACE_METHOD(type_name, method_name, ...) \
    ::rv::Span __rv_span(std::string(type_name) + "::" + (method_name), "method", __FILE__, __LINE__, ##__VA_ARGS__)
