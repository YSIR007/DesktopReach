using System;
using System.Drawing;
using System.IO;
using System.Text;
using System.Web.Script.Serialization;
using System.Windows.Forms;

namespace DesktopReach
{
    internal static class KeyDialog
    {
        public static string AskName(Form owner)
        {
            using (var dialog = NewDialog("创建访问密钥", new Size(422, 132), owner))
            {
                var name = new TextBox { Dock = DockStyle.Fill, MaxLength = 64, AccessibleName = "密钥名称" };
                var create = MainForm.Button("创建", true);
                var cancel = MainForm.Button("取消");
                create.DialogResult = DialogResult.OK;
                cancel.DialogResult = DialogResult.Cancel;
                create.Enabled = false;
                name.TextChanged += (_, __) => create.Enabled = !string.IsNullOrWhiteSpace(name.Text);
                dialog.AcceptButton = create;
                dialog.CancelButton = cancel;
                dialog.Controls.Add(Layout("密钥名称", name, create, cancel));
                return dialog.ShowDialog(owner) == DialogResult.OK ? name.Text.Trim() : null;
            }
        }

        public static void ShowToken(Form owner, string name, string token, ReadyMessage endpoint)
        {
            var pairing = endpoint == null || string.IsNullOrEmpty(endpoint.publicCertificate) ? null
                : new JavaScriptSerializer().Serialize(new {
                    version = 1, url = endpoint.url, certificate = endpoint.publicCertificate, token = token
                });
            using (var dialog = NewDialog("已创建密钥", new Size(565, 165), owner))
            {
                var secret = new TextBox { Text = token, ReadOnly = true, Dock = DockStyle.Fill, AccessibleName = "完整密钥" };
                var copy = MainForm.Button("复制密钥", pairing == null);
                var close = MainForm.Button("完成");
                close.DialogResult = DialogResult.OK;
                dialog.AcceptButton = close;
                dialog.CancelButton = close;
                copy.Click += (_, __) => Copy(dialog, copy, token);
                var explanation = "「" + name + "」的完整密钥只在这里显示一次。";
                if (pairing == null)
                {
                    dialog.Controls.Add(Layout(explanation, secret, copy, close));
                }
                else
                {
                    var copyPairing = MainForm.Button("复制接入信息", true);
                    var save = MainForm.Button("保存接入文件");
                    copyPairing.Click += (_, __) => Copy(dialog, copyPairing, pairing);
                    save.Click += (_, __) => SavePairing(dialog, pairing);
                    dialog.Controls.Add(Layout(explanation + "\n接入信息含访问密钥，请交给获授权的使用者。",
                        secret, copyPairing, save, copy, close));
                }
                dialog.ShowDialog(owner);
            }
        }

        private static void Copy(Form owner, Button button, string text)
        {
            try
            {
                Clipboard.SetText(text);
                button.Text = "已复制";
            }
            catch (System.Runtime.InteropServices.ExternalException)
            {
                MessageBox.Show(owner, "暂时无法写入系统剪贴板。", owner.Text);
            }
        }

        private static void SavePairing(Form owner, string pairing)
        {
            using (var dialog = new SaveFileDialog {
                Title = "保存 DesktopReach 接入文件", FileName = "DesktopReach.desktopreach",
                Filter = "DesktopReach 接入文件 (*.desktopreach)|*.desktopreach",
            })
            {
                if (dialog.ShowDialog(owner) != DialogResult.OK) return;
                try { File.WriteAllText(dialog.FileName, pairing, new UTF8Encoding(false)); }
                catch (IOException) { MessageBox.Show(owner, "无法保存接入文件。", owner.Text); }
                catch (UnauthorizedAccessException) { MessageBox.Show(owner, "没有权限保存到所选位置。", owner.Text); }
            }
        }

        private static Form NewDialog(string title, Size size, Form owner)
        {
            return new Form {
                Text = title, ClientSize = size, Font = owner.Font, Icon = owner.Icon,
                StartPosition = FormStartPosition.CenterParent, ShowInTaskbar = false,
                FormBorderStyle = FormBorderStyle.FixedDialog, MinimizeBox = false, MaximizeBox = false,
                AutoScaleMode = AutoScaleMode.Dpi,
            };
        }

        private static TableLayoutPanel Layout(string text, TextBox value, params Button[] buttons)
        {
            var layout = new TableLayoutPanel { ColumnCount = 1, Dock = DockStyle.Fill, Padding = new Padding(14) };
            layout.Controls.Add(new Label { Text = text, Dock = DockStyle.Top, AutoSize = true }, 0, 0);
            layout.Controls.Add(value, 0, 1);
            var actions = new FlowLayoutPanel { Dock = DockStyle.Fill, AutoSize = true, WrapContents = false };
            actions.Controls.AddRange(buttons);
            layout.Controls.Add(actions, 0, 2);
            return layout;
        }
    }
}
