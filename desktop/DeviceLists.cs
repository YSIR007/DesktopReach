using System;
using System.Drawing;
using System.Linq;
using System.Threading.Tasks;
using System.Windows.Forms;

namespace DesktopReach
{
    internal sealed partial class MainForm
    {
        private readonly TabPage pairingPage = new TabPage("接入") { BackColor = Color.White };
        private readonly TabPage controllerPage = new TabPage("来访设备") { BackColor = Color.White };
        private readonly ListView outgoing = DeviceList("已接入电脑");
        private readonly ListView incoming = DeviceList("访问本机的电脑");
        private readonly Label outgoingHint = LabelFor("还没有接入电脑");
        private readonly Label incomingHint = LabelFor("设备服务已停止");
        private readonly Button refreshDevices = Button("刷新状态");
        private readonly Button reconnectDevice = Button("重新接入");
        private readonly Button removeDevice = Button("移除所选");
        private readonly Timer deviceListTimer = new Timer { Interval = 1000 };
        private static readonly ControllerDevice[] NoControllers = new ControllerDevice[0];
        private PairedDevice[] pairedDevices = new PairedDevice[0];
        private ControllerDevice[] renderedControllers;
        private string refreshError;
        private bool refreshingDevices;
        private bool controllersWereRunning;
        private DateTime nextDeviceCheck;

        private void BuildDevicePages(TabControl tabs)
        {
            outgoing.Columns.Add("电脑", 146);
            outgoing.Columns.Add("设备地址", 142);
            outgoing.Columns.Add("状态", 105);
            outgoing.Columns.Add("上次在线", 122);
            incoming.Columns.Add("电脑", 137);
            incoming.Columns.Add("来源地址", 111);
            incoming.Columns.Add("访问密钥", 106);
            incoming.Columns.Add("状态", 84);
            incoming.Columns.Add("最近活动", 118);
            outgoing.Resize += (_, __) => FitDeviceColumns(outgoing);
            incoming.Resize += (_, __) => FitDeviceColumns(incoming);

            var pairingLayout = DevicePageLayout(6);
            var header = Row(2);
            header.Dock = DockStyle.Fill;
            header.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 100));
            header.ColumnStyles.Add(new ColumnStyle(SizeType.AutoSize));
            header.Controls.Add(outgoingHint, 0, 0);
            header.Controls.Add(refreshDevices, 1, 0);
            pairingLayout.Controls.Add(header, 0, 0);
            pairingLayout.Controls.Add(outgoing, 0, 1);
            var selectionActions = new FlowLayoutPanel { AutoSize = true, Dock = DockStyle.Fill, WrapContents = false };
            selectionActions.Controls.Add(reconnectDevice);
            selectionActions.Controls.Add(removeDevice);
            pairingLayout.Controls.Add(selectionActions, 0, 2);
            pairingLayout.Controls.Add(LabelFor("添加电脑"), 0, 3);
            pairingLayout.Controls.Add(TextWithButtons(pairingText, pastePairing, openPairing, configureCodex), 0, 4);
            SetPairingMessage("粘贴接入信息或打开接入文件。");
            pairingLayout.Controls.Add(pairingResult, 0, 5);
            pairingLayout.Resize += (_, __) => pairingResult.MaximumSize =
                new Size(Math.Max(1, pairingLayout.ClientSize.Width - pairingLayout.Padding.Horizontal - pairingResult.Margin.Horizontal), 0);
            pairingPage.Controls.Add(pairingLayout);

            var controllerLayout = DevicePageLayout(3);
            controllerLayout.Controls.Add(incomingHint, 0, 0);
            controllerLayout.Controls.Add(incoming, 0, 1);
            controllerLayout.Controls.Add(LabelFor("可在「密钥」页撤销来访设备使用的访问密钥。"), 0, 2);
            controllerPage.Controls.Add(controllerLayout);

            outgoing.SelectedIndexChanged += (_, __) => UpdateControls();
            refreshDevices.Click += async (_, __) => await RefreshPairedDevicesAsync();
            reconnectDevice.Click += async (_, __) =>
            {
                var selected = SelectedDevice();
                if (selected == null) return;
                await RunPairingActionAsync(async () =>
                    ShowRegisteredDevice(await device.ReconnectAsync(selected.name), "重新接入成功"), "正在重新接入…");
            };
            removeDevice.Click += async (_, __) => await RemoveSelectedDeviceAsync();
            tabs.SelectedIndexChanged += async (_, __) =>
            {
                if (tabs.SelectedTab == pairingPage) await RefreshPairedDevicesAsync();
                if (tabs.SelectedTab == controllerPage) RenderControllerDevices();
            };
            deviceListTimer.Tick += async (_, __) =>
            {
                if (!Visible) return;
                if (tabs.SelectedTab == controllerPage) RenderControllerDevices();
                if (tabs.SelectedTab == pairingPage && DateTime.UtcNow >= nextDeviceCheck) await RefreshPairedDevicesAsync();
            };
            deviceListTimer.Start();
        }

        private PairedDevice SelectedDevice()
        {
            return outgoing.SelectedItems.Count == 1 ? (PairedDevice)outgoing.SelectedItems[0].Tag : null;
        }

        private void UpdateDeviceControls()
        {
            var selected = SelectedDevice();
            var available = !busy && !refreshingDevices;
            refreshDevices.Enabled = available;
            removeDevice.Enabled = available && selected != null;
            reconnectDevice.Enabled = removeDevice.Enabled && selected.status != "invalid";
            outgoingHint.Text = refreshingDevices ? "正在检查设备连接…"
                : refreshError ?? (pairedDevices.Length == 0 ? "还没有接入电脑" : "已接入电脑 · " + pairedDevices.Length + " 台");
        }

        private async Task RefreshPairedDevicesAsync()
        {
            if (busy || refreshingDevices || IsDisposed) return;
            refreshingDevices = true;
            refreshError = null;
            UpdateControls();
            try
            {
                var stored = await device.ListConnectionsAsync();
                if (IsDisposed) return;
                if (pairedDevices.Length == 0 || stored.Length == 0) RenderPairedDevices(stored);
                if (stored.Length > 0)
                {
                    var checkedDevices = await device.CheckConnectionsAsync(stored.Length);
                    if (!IsDisposed) RenderPairedDevices(checkedDevices);
                }
            }
            catch (Exception error)
            {
                refreshError = "设备列表刷新失败";
                if (!IsDisposed) SetPairingMessage(error.Message, true);
            }
            finally
            {
                nextDeviceCheck = DateTime.UtcNow.AddSeconds(30);
                refreshingDevices = false;
                if (!IsDisposed) UpdateControls();
            }
        }

        private async Task RunPairingActionAsync(Func<Task> action, string progress)
        {
            if (refreshingDevices) return;
            await RunActionAsync(async () =>
            {
                if (progress != null) SetPairingMessage(progress);
                try { await action(); }
                catch (Exception error) { if (!IsDisposed) SetPairingMessage(error.Message, true); }
            });
        }

        private void ShowRegisteredDevice(PairedDevice registered, string message)
        {
            refreshError = null;
            var entries = pairedDevices.Where(entry => entry.name != registered.name).Concat(new[] { registered });
            RenderPairedDevices(entries.ToArray(), registered.name);
            nextDeviceCheck = DateTime.UtcNow.AddSeconds(30);
            SetPairingMessage(message + "，" + DeviceName(registered) + " 已验证并配置到 Codex。重新打开 Codex 后生效。");
            pairingResult.ForeColor = Accent;
        }

        private async Task RemoveSelectedDeviceAsync()
        {
            var selected = SelectedDevice();
            if (selected == null) return;
            await RunPairingActionAsync(async () =>
            {
                var answer = MessageBox.Show(this, "将从本机的接入列表和 Codex 中移除「" + DeviceName(selected) + "」。",
                    "移除电脑", MessageBoxButtons.YesNo, MessageBoxIcon.Warning, MessageBoxDefaultButton.Button2);
                if (answer != DialogResult.Yes) return;
                SetPairingMessage("正在移除接入…");
                await device.RemoveConnectionAsync(selected.name);
                RenderPairedDevices(pairedDevices.Where(entry => entry.name != selected.name).ToArray());
                SetPairingMessage("已移除 " + DeviceName(selected) + "。重新打开 Codex 后生效。");
            }, null);
        }

        private void RenderPairedDevices(PairedDevice[] entries, string selectName = null)
        {
            var selected = SelectedDevice();
            var selectedName = selectName ?? (selected == null ? null : selected.name);
            pairedDevices = entries;
            outgoing.BeginUpdate();
            try
            {
                outgoing.Items.Clear();
                foreach (var entry in entries.OrderBy(DeviceName, StringComparer.CurrentCultureIgnoreCase).ThenBy(entry => entry.url))
                {
                    var row = new ListViewItem(new[] {
                        DeviceName(entry), DeviceAddress(entry), PairingStatus(entry.status), DisplayTime(entry.lastSeenAt)
                    }) { Tag = entry };
                    row.ToolTipText = DeviceName(entry) + " · " + DeviceAddress(entry);
                    if (!string.IsNullOrWhiteSpace(entry.detail)) row.ToolTipText += "\r\n" + entry.detail;
                    if (entry.status == "online") row.ForeColor = Accent;
                    outgoing.Items.Add(row);
                    if (entry.name == selectedName) row.Selected = true;
                }
                if (selectName != null && outgoing.SelectedItems.Count == 1) outgoing.SelectedItems[0].EnsureVisible();
            }
            finally { outgoing.EndUpdate(); }
            FitDeviceColumns(outgoing);
        }

        private void RenderControllerDevices()
        {
            var running = device.IsRunning;
            var entries = running ? device.Controllers : NoControllers;
            if (entries == renderedControllers && running == controllersWereRunning) return;
            renderedControllers = entries;
            controllersWereRunning = running;
            incomingHint.Text = !running ? "设备服务已停止"
                : (entries.Length == 0 ? "暂无控制端连接" : "访问本机的电脑");
            incoming.BeginUpdate();
            try
            {
                incoming.Items.Clear();
                foreach (var entry in entries.OrderBy(entry => entry.computerName).ThenBy(entry => entry.address).ThenBy(entry => entry.keyName))
                {
                    var name = string.IsNullOrEmpty(entry.computerName) ? "未报告电脑名" : entry.computerName;
                    var state = entry.reading ? "读取中" : (entry.connected ? "已连接" : "会话空闲");
                    var row = new ListViewItem(new[] { name, entry.address, entry.keyName, state, DisplayTime(entry.lastActiveAt) });
                    row.ToolTipText = name + " · " + entry.address + " · " + entry.keyName;
                    if (entry.reading || entry.connected) row.ForeColor = Accent;
                    incoming.Items.Add(row);
                }
            }
            finally { incoming.EndUpdate(); }
            FitDeviceColumns(incoming);
        }

        private void SetPairingMessage(string message, bool failed = false)
        {
            pairingResult.Text = message;
            pairingResult.ForeColor = failed ? Color.FromArgb(153, 43, 51) : Color.FromArgb(34, 55, 61);
        }

        private static string DeviceName(PairedDevice entry)
        {
            return string.IsNullOrEmpty(entry.deviceName) ? DeviceAddress(entry) : entry.deviceName;
        }

        private static string DeviceAddress(PairedDevice entry)
        {
            Uri endpoint;
            return Uri.TryCreate(entry.url, UriKind.Absolute, out endpoint) ? endpoint.Host + ":" + endpoint.Port : "";
        }

        private static string PairingStatus(string state)
        {
            switch (state)
            {
                case "online": return "在线";
                case "unauthorized": return "密钥失效";
                case "unreachable": return "连接失败";
                case "invalid": return "需重新导入";
                default: return "待检测";
            }
        }

        private static string DisplayTime(string value)
        {
            DateTimeOffset time;
            return DateTimeOffset.TryParse(value, out time) ? time.ToLocalTime().ToString("yyyy-MM-dd HH:mm") : "—";
        }

        private static ListView DeviceList(string name)
        {
            return new ListView {
                Dock = DockStyle.Fill, View = View.Details, FullRowSelect = true, HideSelection = false, MultiSelect = false,
                AccessibleName = name, ShowItemToolTips = true, UseCompatibleStateImageBehavior = false
            };
        }

        private static void FitDeviceColumns(ListView list)
        {
            var fixedWidth = list.Columns.Cast<ColumnHeader>().Skip(1).Sum(column => column.Width);
            list.Columns[0].Width = Math.Max(98, list.ClientSize.Width - fixedWidth - SystemInformation.VerticalScrollBarWidth);
        }

        private static TableLayoutPanel DevicePageLayout(int rows)
        {
            var layout = Stack();
            layout.AutoSize = false;
            layout.Dock = DockStyle.Fill;
            layout.Padding = new Padding(16, 12, 16, 12);
            layout.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 100));
            layout.RowCount = rows;
            for (int row = 0; row < rows; row++)
                layout.RowStyles.Add(row == 1 ? new RowStyle(SizeType.Percent, 100) : new RowStyle(SizeType.AutoSize));
            return layout;
        }
    }
}
