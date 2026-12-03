using System;
using System.IO;
using System.Security.Cryptography;
using System.Text;
using System.Threading;
using System.Windows.Forms;

namespace DesktopReach
{
    internal static class Program
    {
        [STAThread]
        private static void Main(string[] args)
        {
            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);
            try
            {
                var directory = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "DesktopReach");
                if (args.Length == 2 && args[0] == "--data-dir") directory = Path.GetFullPath(args[1]);
                else if (args.Length != 0) throw new ArgumentException("启动参数无效。");

                string name;
                using (var hash = SHA256.Create())
                    name = @"Local\DesktopReach." + BitConverter.ToString(hash.ComputeHash(Encoding.UTF8.GetBytes(directory.ToUpperInvariant()))).Replace("-", "");
                bool firstInstance;
                using (var mutex = new Mutex(true, name, out firstInstance))
                {
                    if (!firstInstance)
                    {
                        MessageBox.Show("DesktopReach 已在系统托盘中运行。", "DesktopReach", MessageBoxButtons.OK, MessageBoxIcon.Information);
                        return;
                    }
                    try
                    {
                        using (var window = new MainForm(new DeviceProcess(directory))) Application.Run(window);
                    }
                    finally { mutex.ReleaseMutex(); }
                }
            }
            catch (Exception error)
            {
                MessageBox.Show(error.Message, "DesktopReach", MessageBoxButtons.OK, MessageBoxIcon.Error);
            }
        }
    }
}
