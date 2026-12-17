"""Native desktop window host (GTK/WebKitGTK on Linux, pywebview on Windows/macOS)."""
import json
import signal
import sys
import threading
import time

try:
    import gi
    gi.require_version('Gtk', '3.0')
    gi.require_version('WebKit2', '4.1')
    gi.require_version('JavaScriptCore', '4.1')
    from gi.repository import GLib, Gtk, JavaScriptCore, WebKit2
    _BACKEND = 'gtk'
except (ImportError, ValueError):
    try:
        import webview
        _BACKEND = 'pywebview'
    except ImportError:
        raise ImportError('Desktop mode requires PyGObject/GTK3/WebKitGTK4.1 or pywebview')


if _BACKEND == 'gtk':
    class Desktop:
        def __init__(self, filename, page, snapshot, update_colors=None, read_source=None):
            GLib.set_prgname('runtime-visualizer')
            GLib.set_application_name('Runtime Visualizer')
            if not Gtk.init_check()[0]:
                raise RuntimeError('No display available')
            self.window = Gtk.Window(title=f'{filename} — Runtime Visualizer')
            self.window.set_default_size(1250, 820)
            self.window.set_size_request(540, 460)
            self.window.set_icon_name('utilities-system-monitor')
            self.window.connect('destroy', self.closed)
            self.view = WebKit2.WebView.new_with_context(WebKit2.WebContext.new_ephemeral())
            self.view.get_settings().set_enable_write_console_messages_to_stdout(False)
            self.view.connect('web-process-terminated', self.failed)
            self.window.add(self.view)
            self.interrupted = False
            self.failed_view = False

            def request(manager, message, reply):
                payload = snapshot(message.to_int32())
                raw = payload if isinstance(payload, str) else json.dumps(payload)
                value = JavaScriptCore.Value.new_string(message.get_context(), raw)
                reply.return_value(value)
                return True

            def save_colors(manager, message, reply):
                data = json.loads(message.to_string()) if message.is_string() else {}
                result = update_colors(data) if update_colors else {}
                value = JavaScriptCore.Value.new_string(message.get_context(), json.dumps(result))
                reply.return_value(value)
                return True

            def fetch_source(manager, message, reply):
                data = json.loads(message.to_string()) if message.is_string() else {}
                result = read_source(data.get('file', ''), data.get('line', 0)) if read_source else {}
                value = JavaScriptCore.Value.new_string(message.get_context(), json.dumps(result))
                reply.return_value(value)
                return True

            manager = self.view.get_user_content_manager()
            manager.connect('script-message-with-reply-received::trace', request)
            manager.register_script_message_handler_with_reply('trace', None)
            manager.connect('script-message-with-reply-received::colors', save_colors)
            manager.register_script_message_handler_with_reply('colors', None)
            manager.connect('script-message-with-reply-received::source', fetch_source)
            manager.register_script_message_handler_with_reply('source', None)
            self.view.load_html(page.decode('utf8'), None)

        def failed(self, view, reason):
            self.failed_view = True
            print('Desktop renderer stopped:', reason.value_nick, file=sys.stderr)
            self.window.destroy()

        def closed(self, window):
            if Gtk.main_level():
                Gtk.main_quit()

        def run(self, finished, exit_on_finish):
            def poll():
                if finished() and exit_on_finish:
                    self.window.destroy()
                return True

            def interrupt():
                self.interrupted = True
                self.window.destroy()
                return True

            timer = GLib.timeout_add(80, poll)
            handler = GLib.unix_signal_add(GLib.PRIORITY_DEFAULT, signal.SIGINT, interrupt)
            self.window.show_all()
            try:
                Gtk.main()
            finally:
                GLib.source_remove(timer)
                GLib.source_remove(handler)
            if self.interrupted:
                raise KeyboardInterrupt
else:
    class Desktop:
        def __init__(self, filename, page, snapshot, update_colors=None, read_source=None):
            self.failed_view = False
            self._html = page.decode('utf8')
            self._title = f'{filename} — Runtime Visualizer'

            class Api:
                def trace(self, cursor):
                    payload = snapshot(int(cursor))
                    return payload if isinstance(payload, str) else json.dumps(payload)

                def colors(self, raw):
                    data = json.loads(raw) if isinstance(raw, str) else (raw or {})
                    return json.dumps(update_colors(data) if update_colors else {})

                def source(self, raw):
                    data = json.loads(raw) if isinstance(raw, str) else (raw or {})
                    result = read_source(data.get('file', ''), data.get('line', 0)) if read_source else {}
                    return json.dumps(result)

            self._api = Api()
            self.window = webview.create_window(
                self._title, html=self._html, js_api=self._api,
                width=1250, height=820, min_size=(540, 460)
            )

        def run(self, finished, exit_on_finish):
            stop = threading.Event()

            def watch():
                while not stop.is_set():
                    if finished() and exit_on_finish:
                        try:
                            self.window.destroy()
                        except Exception:
                            pass
                        return
                    time.sleep(0.08)

            watcher = threading.Thread(target=watch, daemon=True)
            watcher.start()
            try:
                webview.start()
            finally:
                stop.set()
