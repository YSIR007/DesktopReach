using System;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Linq;
using System.Net;
using System.Net.NetworkInformation;
using System.Net.Sockets;
using System.Text;
using System.Threading.Tasks;
using System.Windows.Forms;

namespace DesktopReach
{
    internal sealed class MainForm : Form
    {
        private const int MaxPairingLength = 16384;
        private static readonly Color Accent = Color.FromArgb(21, 105, 96);
        private readonly DeviceProcess device;
        private readonly TextBox workspace = PathBox("共享目录", false);
        private readonly ComboBox host = new ComboBox {
            Dock = DockStyle.Fill, DropDownStyle = ComboBoxStyle.DropDownList, AccessibleName = "局域网 IPv4"
        };
        private readonly NumericUpDown port = new NumericUpDown { Maximum = 65535, Value = 8765, AccessibleName = "端口", Width = 88 };
        private readonly TextBox address = PathBox("MCP 地址");
        private readonly Label status = new Label { Dock = DockStyle.Fill, TextAlign = ContentAlignment.MiddleRight };
        private readonly Label errorText = new Label { Dock = DockStyle.Fill, AutoSize = true, ForeColor = Color.FromArgb(153, 43, 51) };
        private readonly Label keyHint = new Label { AutoSize = true };
        private readonly ListView keys = new ListView { Dock = DockStyle.Fill, View = View.Details, FullRowSelect = true, MultiSelect = false, AccessibleName = "访问密钥" };
        private readonly Button toggle = Button("启动服务", true);
        private readonly Button createKey = Button("创建密钥", true);
        private readonly Button revokeKey = Button("撤销所选");
        private readonly Button copyAddress = Button("复制地址");
        private readonly Button exportCertificate = Button("导出证书");
        private readonly TextBox pairingText = new TextBox {
            AccessibleName = "接入信息", UseSystemPasswordChar = true, MaxLength = MaxPairingLength
        };
        private readonly Button pastePairing = Button("粘贴");
        private readonly Button openPairing = Button("打开接入文件");
        private readonly Button configureCodex = Button("配置 Codex", true);
        private readonly Label pairingResult = LabelFor("");
        private readonly ToolStripMenuItem trayToggle = new ToolStripMenuItem("启动服务");
        private readonly ToolStripMenuItem trayCopy = new ToolStripMenuItem("复制 MCP 地址");
        private readonly ToolStripMenuItem trayExit = new ToolStripMenuItem("退出 DesktopReach");
        private NotifyIcon tray;
        private readonly TableLayoutPanel settings;
        private bool busy;
        private DeviceSettings storedSettings;
        private ReadyMessage endpoint;
        private bool quitting;

        public MainForm(DeviceProcess device)
        {
            this.device = device;
            Text = "DesktopReach";
            Icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath);
            Font = new Font("Microsoft YaHei UI", 9F);
            AutoScaleMode = AutoScaleMode.Dpi;
            ClientSize = new Size(558, 430);
            MinimumSize = new Size(500, 400);
            StartPosition = FormStartPosition.CenterScreen;
            ShowInTaskbar = false;
            BackColor = Color.FromArgb(246, 249, 249);

            var frame = Stack();
            frame.Dock = DockStyle.Fill;
            frame.AutoSize = false;
            frame.Padding = new Padding(14, 8, 14, 12);
            frame.RowStyles.Add(new RowStyle(SizeType.Absolute, 56));
            frame.RowStyles.Add(new RowStyle(SizeType.Percent, 100));
            frame.RowStyles.Add(new RowStyle(SizeType.AutoSize));
            var heading = Row(2);
            heading.Dock = DockStyle.Fill;
            heading.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 100));
            heading.ColumnStyles.Add(new ColumnStyle(SizeType.Absolute, 125));
            heading.Controls.Add(new Label {
                Text = "DesktopReach",
                Font = new Font(Font.FontFamily, 19F, FontStyle.Bold),
                ForeColor = Color.FromArgb(21, 49, 58),
                TextAlign = ContentAlignment.MiddleLeft,
                Dock = DockStyle.Fill,
            }, 0, 0);
            heading.Controls.Add(status, 1, 0);
            frame.Controls.Add(heading, 0, 0);

            var tabs = new TabControl { Dock = DockStyle.Fill };
            var servicePage = new TabPage("服务") { AutoScroll = true, BackColor = Color.White };
            var keyPage = new TabPage("密钥") { BackColor = Color.White };
            var pairingPage = new TabPage("接入") { BackColor = Color.White };
            tabs.TabPages.Add(servicePage);
            tabs.TabPages.Add(keyPage);
            tabs.TabPages.Add(pairingPage);
            frame.Controls.Add(tabs, 0, 1);
            errorText.Margin = new Padding(2, 6, 2, 2);
            frame.Controls.Add(errorText, 0, 2);
            Controls.Add(frame);

            var serviceLayout = Stack();
            serviceLayout.Padding = new Padding(16, 12, 16, 12);
            servicePage.Controls.Add(serviceLayout);
            settings = Stack();
            settings.Controls.Add(LabelFor("共享目录"));
            settings.Controls.Add(Field(workspace, "选择目录", () => ChooseWorkspace()));
            var network = Row(2);
            network.Dock = DockStyle.Top;
            network.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 100));
            network.ColumnStyles.Add(new ColumnStyle(SizeType.AutoSize));
            var lanAddress = Stack();
            lanAddress.Controls.Add(LabelFor("局域网 IPv4"));
            lanAddress.Controls.Add(host);
            network.Controls.Add(lanAddress, 0, 0);
            var lanPort = Stack();
            lanPort.Controls.Add(LabelFor("端口"));
            lanPort.Controls.Add(port);
            network.Controls.Add(lanPort, 1, 0);
            settings.Controls.Add(network);
            serviceLayout.Controls.Add(settings);
            serviceLayout.Controls.Add(toggle);
            serviceLayout.Controls.Add(LabelFor("MCP 地址"));
            serviceLayout.Controls.Add(TextWithButtons(address, copyAddress, exportCertificate));
            serviceLayout.Controls.Add(LabelFor("到「密钥」页创建其他电脑使用的接入信息。"));

            var keyLayout = Stack();
            keyLayout.AutoSize = false;
            keyLayout.Dock = DockStyle.Fill;
            keyLayout.Padding = new Padding(16, 12, 16, 12);
            keyLayout.RowStyles.Add(new RowStyle(SizeType.AutoSize));
            keyLayout.RowStyles.Add(new RowStyle(SizeType.Percent, 100));
            keyLayout.RowStyles.Add(new RowStyle(SizeType.AutoSize));
            keyLayout.Controls.Add(keyHint, 0, 0);
            keys.Columns.Add("名称", 248);
            keys.Columns.Add("创建时间", 194);
            keyLayout.Controls.Add(keys, 0, 1);
            var keyActions = new FlowLayoutPanel { AutoSize = true, Dock = DockStyle.Fill, WrapContents = false };
            keyActions.Controls.Add(createKey);
            keyActions.Controls.Add(revokeKey);
            keyLayout.Controls.Add(keyActions, 0, 2);
            keyPage.Controls.Add(keyLayout);

            var pairingLayout = Stack();
            pairingLayout.Padding = new Padding(16, 12, 16, 12);
            pairingLayout.Controls.Add(LabelFor("粘贴其他电脑复制的接入信息或文件，也可以直接打开文件。"));
            pairingLayout.Controls.Add(TextWithButtons(pairingText, pastePairing, openPairing));
            pairingLayout.Controls.Add(configureCodex);
            pairingLayout.Controls.Add(pairingResult);
            pairingPage.Controls.Add(pairingLayout);

            var menu = new ContextMenuStrip();
            menu.Items.Add("打开 DesktopReach", null, (_, __) => ShowPanel());
            menu.Items.Add(trayToggle);
            menu.Items.Add(trayCopy);
            menu.Items.Add(new ToolStripSeparator());
            menu.Items.Add(trayExit);
            tray = new NotifyIcon { Icon = Icon, Text = "DesktopReach", ContextMenuStrip = menu, Visible = true };
            tray.MouseClick += (_, e) => { if (e.Button == MouseButtons.Left) ShowPanel(); };
            trayToggle.Click += async (_, __) => await RunActionAsync(ToggleServiceAsync);
            trayCopy.Click += (_, __) => CopyAddress();
            trayExit.Click += async (_, __) => await RunActionAsync(ExitAsync);
            toggle.Click += async (_, __) => await RunActionAsync(ToggleServiceAsync);
            copyAddress.Click += (_, __) => CopyAddress();
            exportCertificate.Click += async (_, __) => await RunActionAsync(ExportCertificateAsync);
            pastePairing.Click += async (_, __) => await RunActionAsync(() => {
                if (Clipboard.ContainsFileDropList())
                {
                    var files = Clipboard.GetFileDropList();
                    if (files.Count != 1) throw new InvalidOperationException("请一次粘贴一个接入文件。");
                    LoadPairingFile(files[0]);
                }
                else SetPairingText(Clipboard.GetText());
                return Task.CompletedTask;
            });
            openPairing.Click += async (_, __) => await RunActionAsync(() => {
                OpenPairingFile();
                return Task.CompletedTask;
            });
            pairingText.TextChanged += (_, __) => {
                pairingResult.Text = "";
                UpdateControls();
            };
            configureCodex.Click += async (_, __) => await RunActionAsync(ConfigureCodexAsync);
            keys.SelectedIndexChanged += (_, __) => UpdateControls();
            createKey.Click += async (_, __) => await RunActionAsync(CreateKeyAsync);
            revokeKey.Click += async (_, __) => await RunActionAsync(RevokeKeyAsync);
            device.Exited += ServiceExited;
            Shown += async (_, __) => await RunActionAsync(LoadSettingsAsync);
            UpdateControls();
        }

        private async Task LoadSettingsAsync()
        {
            var current = device.LoadSettings();
            RefreshLanAddresses(current == null ? null : current.host);
            if (current == null) return;
            workspace.Text = current.workspace;
            port.Value = Math.Min(65535, Math.Max(0, current.port));
            storedSettings = current;
            if (string.IsNullOrEmpty(current.tlsCert) || HasCertificateFiles(current)) await RefreshKeysAsync();
        }

        private void RefreshLanAddresses(string preferred)
        {
            host.Items.Clear();
            try
            {
                foreach (var ip in NetworkInterface.GetAllNetworkInterfaces()
                    .Where(adapter => adapter.OperationalStatus == OperationalStatus.Up)
                    .Select(adapter => adapter.GetIPProperties())
                    .OrderByDescending(network => network.GatewayAddresses.Any(gateway =>
                        gateway.Address.AddressFamily == AddressFamily.InterNetwork && !IPAddress.Any.Equals(gateway.Address)))
                    .SelectMany(network => network.UnicastAddresses)
                    .Where(entry => entry.Address.AddressFamily == AddressFamily.InterNetwork && IsLan(entry.Address.GetAddressBytes()))
                    .Select(entry => entry.Address.ToString()).Distinct())
                    host.Items.Add(ip);
            }
            catch (NetworkInformationException) { }
            if (preferred != null && host.Items.Contains(preferred)) host.SelectedItem = preferred;
            else if (host.Items.Count > 0) host.SelectedIndex = 0;
        }

        private async Task ToggleServiceAsync()
        {
            if (device.IsRunning)
            {
                await device.StopAsync();
                return;
            }
            if (!Directory.Exists(workspace.Text)) throw new InvalidOperationException("请先选择共享目录。");
            RefreshLanAddresses(host.SelectedItem as string);
            var selectedHost = host.SelectedItem as string;
            if (selectedHost == null) throw new InvalidOperationException("未找到可用的局域网 IPv4，请连接网络后重试。");
            var newConfig = new DeviceSettings {
                workspace = workspace.Text,
                host = selectedHost,
                port = (int)port.Value,
            };
            if (storedSettings != null && storedSettings.host == selectedHost && HasCertificateFiles(storedSettings))
            {
                newConfig.tlsCert = storedSettings.tlsCert;
                newConfig.tlsKey = storedSettings.tlsKey;
            }
            await device.SaveSettingsAsync(newConfig);
            storedSettings = newConfig;
            endpoint = await device.StartAsync();
            address.Text = endpoint.url;
            await RefreshKeysAsync();
        }

        private async Task RefreshKeysAsync()
        {
            var items = await device.ListKeysAsync();
            keys.BeginUpdate();
            try
            {
                keys.Items.Clear();
                foreach (var key in items)
                {
                    DateTime created;
                    var stamp = DateTime.TryParse(key.createdAt, out created) ? created.ToString("yyyy-MM-dd HH:mm") : key.createdAt;
                    keys.Items.Add(new ListViewItem(new[] { key.name, stamp }) { Tag = key });
                }
            }
            finally { keys.EndUpdate(); }
        }

        private async Task CreateKeyAsync()
        {
            var name = KeyDialog.AskName(this);
            if (name == null) return;
            var created = await device.CreateKeyAsync(name);
            KeyDialog.ShowToken(this, created.name, created.token, device.IsRunning ? endpoint : null);
            await RefreshKeysAsync();
        }

        private void SetPairingText(string text)
        {
            if (string.IsNullOrWhiteSpace(text)) throw new InvalidOperationException("请先复制接入信息。");
            if (text.Length > MaxPairingLength) throw new InvalidOperationException("接入信息过长。");
            pairingText.Text = text.Trim();
        }

        private void OpenPairingFile()
        {
            using (var dialog = new OpenFileDialog {
                Title = "打开 DesktopReach 接入文件", CheckFileExists = true,
                Filter = "DesktopReach 接入文件 (*.desktopreach)|*.desktopreach",
            })
            {
                if (dialog.ShowDialog(this) != DialogResult.OK) return;
                LoadPairingFile(dialog.FileName);
            }
        }

        private void LoadPairingFile(string path)
        {
            if (!Path.GetExtension(path).Equals(".desktopreach", StringComparison.OrdinalIgnoreCase))
                throw new InvalidOperationException("请选择 .desktopreach 接入文件。");
            if (new FileInfo(path).Length > MaxPairingLength) throw new InvalidOperationException("接入文件过大。");
            SetPairingText(File.ReadAllText(path, Encoding.UTF8));
        }

        private async Task ConfigureCodexAsync()
        {
            var registered = await device.ConfigureCodexAsync(pairingText.Text.Trim());
            pairingText.Clear();
            pairingResult.Text = "已配置 " + registered.name + "。重开 Codex 后可用 /mcp 查看。";
        }

        private async Task RevokeKeyAsync()
        {
            if (keys.SelectedItems.Count != 1) return;
            var key = (AccessKey)keys.SelectedItems[0].Tag;
            var reply = MessageBox.Show(this, "撤销「" + key.name + "」会断开使用该密钥的客户端。", "撤销密钥",
                MessageBoxButtons.YesNo, MessageBoxIcon.Warning, MessageBoxDefaultButton.Button2);
            if (reply != DialogResult.Yes) return;
            await device.RevokeKeyAsync(key.id);
            await RefreshKeysAsync();
        }

        private async Task ExitAsync()
        {
            await device.StopAsync();
            quitting = true;
            Close();
        }

        private async Task RunActionAsync(Func<Task> action)
        {
            if (busy) return;
            busy = true;
            errorText.Text = "";
            UpdateControls();
            try { await action(); }
            catch (Exception error)
            {
                if (!IsDisposed)
                {
                    errorText.Text = error.Message;
                    if (!Visible) ShowPanel();
                }
            }
            finally
            {
                busy = false;
                if (!IsDisposed) UpdateControls();
            }
        }

        private void UpdateControls()
        {
            if (tray == null) return;
            bool running = device.IsRunning;
            settings.Enabled = !busy && !running;
            toggle.Enabled = trayToggle.Enabled = trayExit.Enabled = !busy;
            toggle.Text = trayToggle.Text = running ? "停止服务" : "启动服务";
            copyAddress.Enabled = trayCopy.Enabled = running && address.TextLength > 0;
            exportCertificate.Enabled = !busy && running && endpoint != null && !string.IsNullOrEmpty(endpoint.publicCertificate);
            pairingText.Enabled = pastePairing.Enabled = openPairing.Enabled = !busy;
            configureCodex.Enabled = !busy && !string.IsNullOrWhiteSpace(pairingText.Text);
            bool configured = storedSettings != null;
            createKey.Enabled = !busy && configured;
            revokeKey.Enabled = createKey.Enabled && keys.SelectedItems.Count == 1;
            status.Text = busy ? "处理中" : (running ? "运行中" : (configured ? "已停止" : "待设置"));
            status.ForeColor = running ? Accent : Color.FromArgb(67, 85, 91);
            tray.Text = "DesktopReach · " + status.Text;
            keyHint.Text = configured ? (keys.Items.Count == 0 ? "还没有访问密钥" : "访问密钥")
                : "请先在服务页选择共享目录并启动。";
            if (!running)
            {
                address.Clear();
                endpoint = null;
            }
        }

        private void ShowPanel()
        {
            if (IsDisposed) return;
            Show();
            WindowState = FormWindowState.Normal;
            Activate();
        }

        private void ServiceExited()
        {
            if (!IsHandleCreated || IsDisposed) return;
            try
            {
                BeginInvoke((Action)(() =>
                {
                    if (!busy && address.TextLength > 0) errorText.Text = "设备服务已退出。";
                    UpdateControls();
                }));
            }
            catch (InvalidOperationException) { }
        }

        private void CopyAddress()
        {
            if (address.TextLength == 0) return;
            try { Clipboard.SetText(address.Text); }
            catch (System.Runtime.InteropServices.ExternalException) { errorText.Text = "暂时无法写入系统剪贴板。"; }
        }

        protected override void OnFormClosing(FormClosingEventArgs e)
        {
            if (!quitting && e.CloseReason == CloseReason.UserClosing)
            {
                e.Cancel = true;
                Hide();
            }
            base.OnFormClosing(e);
        }

        protected override void Dispose(bool disposing)
        {
            if (disposing && tray != null)
            {
                device.Exited -= ServiceExited;
                tray.Visible = false;
                tray.ContextMenuStrip.Dispose();
                tray.Dispose();
                tray = null;
            }
            base.Dispose(disposing);
        }

        private void ChooseWorkspace()
        {
            using (var dialog = new FolderBrowserDialog { Description = "选择 DesktopReach 可以读取的共享目录", SelectedPath = workspace.Text })
                if (dialog.ShowDialog(this) == DialogResult.OK) workspace.Text = dialog.SelectedPath;
        }

        private async Task ExportCertificateAsync()
        {
            var active = endpoint;
            if (active == null || string.IsNullOrEmpty(active.publicCertificate)) return;
            var directory = device.CertificateExportDirectory;
            var name = "DesktopReach-" + new Uri(active.url).Host.Replace('.', '-');
            var certificate = Convert.FromBase64String(active.publicCertificate);
            var pem = "-----BEGIN CERTIFICATE-----\r\n" + Convert.ToBase64String(certificate, Base64FormattingOptions.InsertLineBreaks)
                + "\r\n-----END CERTIFICATE-----\r\n";
            await Task.Run(() =>
            {
                Directory.CreateDirectory(directory);
                File.WriteAllBytes(Path.Combine(directory, name + ".cer"), certificate);
                File.WriteAllText(Path.Combine(directory, name + ".pem"), pem, Encoding.ASCII);
            });
            using (Process.Start(new ProcessStartInfo(directory) { UseShellExecute = true })) { }
        }

        private static bool HasCertificateFiles(DeviceSettings config)
        {
            return File.Exists(config.tlsCert) && File.Exists(config.tlsKey);
        }

        private static bool IsLan(byte[] bytes)
        {
            return bytes.Length == 4 && (bytes[0] == 10 || (bytes[0] == 192 && bytes[1] == 168)
                || (bytes[0] == 172 && bytes[1] >= 16 && bytes[1] <= 31));
        }

        private static TextBox PathBox(string name, bool readOnly = true)
        {
            return new TextBox { Dock = DockStyle.Fill, ReadOnly = readOnly, AccessibleName = name };
        }

        private static Label LabelFor(string text)
        {
            return new Label { Text = text, AutoSize = true, Margin = new Padding(3, 6, 3, 3), ForeColor = Color.FromArgb(34, 55, 61) };
        }

        internal static Button Button(string text, bool primary = false)
        {
            var button = new Button { Text = text, AutoSize = true, MinimumSize = new Size(88, 30), Margin = new Padding(3) };
            if (primary)
            {
                button.FlatStyle = FlatStyle.Flat;
                button.BackColor = Accent;
                button.ForeColor = Color.White;
                button.FlatAppearance.BorderSize = 0;
            }
            return button;
        }

        private static TableLayoutPanel Stack()
        {
            return new TableLayoutPanel { ColumnCount = 1, Dock = DockStyle.Top, AutoSize = true, AutoSizeMode = AutoSizeMode.GrowAndShrink };
        }

        private static TableLayoutPanel Row(int columns)
        {
            return new TableLayoutPanel { ColumnCount = columns, RowCount = 1, AutoSize = true, AutoSizeMode = AutoSizeMode.GrowAndShrink };
        }

        private static TableLayoutPanel TextWithButtons(TextBox box, params Button[] buttons)
        {
            var row = Row(1 + buttons.Length);
            row.Dock = DockStyle.Top;
            row.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 100));
            box.Anchor = AnchorStyles.Left | AnchorStyles.Right;
            box.Dock = DockStyle.None;
            row.Controls.Add(box, 0, 0);
            for (int i = 0; i < buttons.Length; i++)
            {
                row.ColumnStyles.Add(new ColumnStyle(SizeType.AutoSize));
                row.Controls.Add(buttons[i], i + 1, 0);
            }
            return row;
        }

        private static TableLayoutPanel Field(TextBox box, string title, Action action)
        {
            var button = Button(title);
            button.Click += (_, __) => action();
            return TextWithButtons(box, button);
        }
    }
}
