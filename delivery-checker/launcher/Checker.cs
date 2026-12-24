// 도로대장_납품검수.exe — 납품 검수 프로그램의 실행 창(제어판).
// 하는 일: 같은 폴더의 프로그램\runtime\node.exe 로 검수 서버(delivery-checker\server.js)를 창 없이 띄우고,
//          상태를 보여 주는 작은 창과 [검수 화면 열기] 버튼을 제공한다. 창을 닫으면 서버도 함께 끝난다.
//          (검은 콘솔 창과 .bat 없이 프로그램처럼 실행되게 하려는 것 — 검수 화면 자체는 기존처럼 브라우저에서 열린다)
// 빌드: delivery-checker\build-portable.js 가 csc.exe 로 컴파일한다(C# 5 / .NET Framework 4 — Windows 10·11 에 기본 포함).
//   /win32icon:assets\checker.ico /resource:assets\checker-256.png,logo.png
// 개발자용 시험: 도로대장_납품검수.exe --shot 저장할.png  → 서버가 뜬 뒤 창을 PNG 로 저장하고 스스로 종료한다.
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Windows.Forms;

[assembly: AssemblyTitle("도로대장 납품 검수")]
[assembly: AssemblyDescription("도로대장 납품 폴더·ZIP을 서버에 올리기 전에 검사하는 프로그램")]
[assembly: AssemblyProduct("도로대장 납품 검수 (Road Ledger Delivery Checker)")]
[assembly: AssemblyCompany("__LEGAL_OWNER__")]
[assembly: AssemblyCopyright("__COPYRIGHT_NOTICE__")]
[assembly: AssemblyVersion("1.0.0.0")]
[assembly: AssemblyFileVersion("1.0.0.0")]
// 배포본 추적용 숨은 식별자(워터마크) — build-portable.js가 빌드마다 값을 채워 넣는다. 탐색기 "속성"
// 일반 탭에는 안 보이고(파일 설명/회사/저작권만 거기 표시됨), .NET 어셈블리 메타데이터를 직접 읽어야 보인다.
[assembly: AssemblyMetadata("BuildId", "__BUILD_ID__")]

// 이 창(exe)이 어떤 이유로든 끝나면(작업 관리자로 종료, 오류 등) 띄워 둔 검수 서버(node.exe)도 함께 끝나게 묶어 두는 장치.
// Windows 작업 개체(Job Object)의 "핸들이 닫히면 소속 프로세스를 모두 종료" 옵션을 쓴다. 실패해도(구형 환경 등) 프로그램은 그대로 동작한다.
static class JobGuard
{
    [StructLayout(LayoutKind.Sequential)] struct IO_COUNTERS { public ulong a, b, c, d, e, f; }
    [StructLayout(LayoutKind.Sequential)] struct BASIC_LIMIT
    {
        public long PerProcessUserTimeLimit, PerJobUserTimeLimit; public uint LimitFlags; public UIntPtr MinWs, MaxWs;
        public uint ActiveProcessLimit; public UIntPtr Affinity; public uint PriorityClass, SchedulingClass;
    }
    [StructLayout(LayoutKind.Sequential)] struct EXTENDED_LIMIT
    {
        public BASIC_LIMIT Basic; public IO_COUNTERS Io; public UIntPtr ProcessMemoryLimit, JobMemoryLimit, PeakProcessMemoryUsed, PeakJobMemoryUsed;
    }
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] static extern IntPtr CreateJobObject(IntPtr attrs, string name);
    [DllImport("kernel32.dll")] static extern bool SetInformationJobObject(IntPtr job, int infoClass, IntPtr info, uint size);
    [DllImport("kernel32.dll")] static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);

    static IntPtr job = IntPtr.Zero;

    public static void Add(Process p)
    {
        try
        {
            if (job == IntPtr.Zero)
            {
                job = CreateJobObject(IntPtr.Zero, null);
                if (job == IntPtr.Zero) return;
                EXTENDED_LIMIT info = new EXTENDED_LIMIT();
                info.Basic.LimitFlags = 0x2000; // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
                int size = Marshal.SizeOf(typeof(EXTENDED_LIMIT));
                IntPtr mem = Marshal.AllocHGlobal(size);
                try
                {
                    Marshal.StructureToPtr(info, mem, false);
                    if (!SetInformationJobObject(job, 9, mem, (uint)size)) { job = IntPtr.Zero; return; } // 9 = ExtendedLimitInformation
                }
                finally { Marshal.FreeHGlobal(mem); }
            }
            AssignProcessToJobObject(job, p.Handle);
        }
        catch (Exception) { }
    }
}

static class Program
{
    [DllImport("user32.dll")] static extern bool SetProcessDPIAware();

    [STAThread]
    static int Main(string[] args)
    {
        try { SetProcessDPIAware(); } catch (Exception) { }
        string dir = AppDomain.CurrentDomain.BaseDirectory;
        string shot = null;
        for (int i = 0; i < args.Length - 1; i++) if (args[i] == "--shot") shot = args[i + 1];

        // 폴더마다 하나만 실행(경로를 해시한 이름의 뮤텍스)
        string id;
        using (SHA1 sha = SHA1.Create())
            id = BitConverter.ToString(sha.ComputeHash(Encoding.UTF8.GetBytes(dir.ToLowerInvariant()))).Replace("-", "");
        bool created;
        using (Mutex mutex = new Mutex(true, "Local\\RoadLedgerChecker-" + id, out created))
        {
            if (!created)
            {
                MessageBox.Show("도로대장 납품 검수가 이미 실행 중입니다.\n작업 표시줄에서 열려 있는 창을 확인하세요.",
                    "도로대장 납품 검수", MessageBoxButtons.OK, MessageBoxIcon.Information);
                return 0;
            }
            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);
            Application.Run(new MainForm(dir, shot));
            return 0;
        }
    }
}

// 상태 표시 — 로고의 초록 체크 배지와 같은 모양의 원. 실행 중 = 초록 체크, 시작 중 = 노랑 점 셋, 멈춤 = 빨강 느낌표.
// 글자(●)로 그리면 글줄과 높이가 어긋나고 글꼴에 따라 모양이 달라져서 직접 그린다.
class StatusMark : Control
{
    public string State = "starting";
    static readonly Color Green = Color.FromArgb(34, 165, 90), Amber = Color.FromArgb(230, 160, 0), Red = Color.FromArgb(205, 66, 60);

    public StatusMark()
    {
        SetStyle(ControlStyles.UserPaint | ControlStyles.AllPaintingInWmPaint | ControlStyles.OptimizedDoubleBuffer | ControlStyles.ResizeRedraw, true);
        Size = new Size(28, 28); BackColor = Color.White;
    }

    protected override void OnPaint(PaintEventArgs e)
    {
        Graphics g = e.Graphics;
        g.Clear(BackColor);
        g.SmoothingMode = System.Drawing.Drawing2D.SmoothingMode.AntiAlias;
        Color c = State == "running" ? Green : (State == "stopped" ? Red : Amber);
        using (Brush b = new SolidBrush(c)) g.FillEllipse(b, 0.5f, 0.5f, Width - 2, Height - 2);
        using (Pen p = new Pen(Color.White, 2.6f))
        {
            p.StartCap = System.Drawing.Drawing2D.LineCap.Round; p.EndCap = System.Drawing.Drawing2D.LineCap.Round; p.LineJoin = System.Drawing.Drawing2D.LineJoin.Round;
            if (State == "running") g.DrawLines(p, new PointF[] { new PointF(8f, 14.5f), new PointF(12.5f, 19f), new PointF(20f, 10f) });
            else if (State == "stopped")
            {
                g.DrawLine(p, 14f, 7.5f, 14f, 15.5f);
                g.FillEllipse(Brushes.White, 12.5f, 18.2f, 3.2f, 3.2f);
            }
            else foreach (float x in new float[] { 8.2f, 14f, 19.8f }) g.FillEllipse(Brushes.White, x - 1.7f, 12.3f, 3.4f, 3.4f);
        }
    }
}

class MainForm : Form
{
    const string AppTitle = "도로대장 납품 검수";

    readonly string baseDir;       // exe 가 있는 폴더
    readonly string appDir;        // 프로그램 폴더(node, 서버 코드)
    readonly string shotPath;      // 시험용: 창을 저장할 PNG 경로(없으면 일반 실행)
    Process server;
    bool stopping;                 // 우리가 끄는 중(예상된 종료)
    bool closeConfirmed;
    string url;                    // http://127.0.0.1:포트/
    bool openedOnce;
    readonly List<string> recent = new List<string>();

    // 화면
    StatusMark mark;
    Label stText, stDetail;
    Button btnOpen, btnHelp, btnRestart, btnExit;
    RichTextBox logBox;            // 줄이 넘칠 때만 스크롤바가 나온다(TextBox 는 항상 보임)
    System.Windows.Forms.Timer shotTimer;

    // 색: 파랑은 로고에서 뽑은 하나(CBlue)만 쓰고, 눈에 띄는 색은 상태 표시(초록/노랑/빨강)와 기본 버튼뿐이다.
    static readonly Color CLine = Color.FromArgb(214, 222, 234);
    static readonly Color CBg = Color.FromArgb(244, 246, 250);
    static readonly Color CText = Color.FromArgb(33, 44, 62);
    static readonly Color CMuted = Color.FromArgb(103, 116, 138);
    static readonly Color CBlue = Color.FromArgb(32, 108, 176);
    static readonly Color CBlueH = Color.FromArgb(25, 88, 146);
    static readonly Color CGray = Color.FromArgb(226, 231, 238);
    static readonly Color CGrayH = Color.FromArgb(209, 216, 227);
    static readonly Color COffBack = Color.FromArgb(233, 236, 241);
    static readonly Color COffFore = Color.FromArgb(154, 164, 180);

    public MainForm(string baseDir, string shotPath)
    {
        this.baseDir = baseDir;
        this.appDir = Path.Combine(baseDir, "프로그램");
        this.shotPath = shotPath;
        BuildUi();
        Shown += delegate { StartServer(); };
        FormClosing += OnFormClosing;
    }

    // ------------------------------------------------------------------ 화면
    Button NewButton(string text, int x, int y, int w, int h, Color back, Color hover, Color fore, Font font)
    {
        Button b = new Button();
        b.Text = text; b.Location = new Point(x, y); b.Size = new Size(w, h);
        b.FlatStyle = FlatStyle.Flat; b.FlatAppearance.BorderSize = 0;
        b.FlatAppearance.MouseOverBackColor = hover; b.FlatAppearance.MouseDownBackColor = hover;
        b.BackColor = back; b.ForeColor = fore; b.Font = font; b.Cursor = Cursors.Hand; b.UseVisualStyleBackColor = false;
        b.Tag = new Color[] { back, hover, fore };
        Controls.Add(b);
        return b;
    }

    static void SetEnabled(Button b, bool on)
    {
        Color[] c = (Color[])b.Tag;
        b.Enabled = on;
        b.BackColor = on ? c[0] : COffBack;
        b.ForeColor = on ? c[2] : COffFore;
        b.FlatAppearance.MouseOverBackColor = on ? c[1] : COffBack;
        b.Cursor = on ? Cursors.Hand : Cursors.Default;
    }

    void BuildUi()
    {
        Text = AppTitle; StartPosition = FormStartPosition.CenterScreen; FormBorderStyle = FormBorderStyle.FixedSingle;
        MaximizeBox = false; ClientSize = new Size(520, 464); BackColor = CBg;
        Font = new Font("맑은 고딕", 9.5f);
        try { Icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath); } catch (Exception) { }

        // 머리글 — 배경과 같은 밝은 면. 로고(실제 브랜드)와 제목만 두고, 아래에 가는 선 하나로 구분한다.
        PictureBox logo = new PictureBox(); logo.Location = new Point(20, 16); logo.Size = new Size(48, 48); logo.SizeMode = PictureBoxSizeMode.Zoom; logo.BackColor = CBg;
        try
        {
            using (Stream s = Assembly.GetExecutingAssembly().GetManifestResourceStream("logo.png")) { if (s != null) logo.Image = Image.FromStream(s); }
        }
        catch (Exception) { }
        Controls.Add(logo);
        Label t1 = new Label(); t1.Text = AppTitle; t1.Location = new Point(80, 14); t1.AutoSize = true; t1.ForeColor = CText; t1.BackColor = CBg;
        t1.Font = new Font("맑은 고딕", 16f, FontStyle.Bold); Controls.Add(t1);
        Label t2 = new Label(); t2.Text = "서버에 올리기 전에 납품 폴더·ZIP을 미리 검사합니다"; t2.Location = new Point(82, 46); t2.AutoSize = true;
        t2.ForeColor = CMuted; t2.BackColor = CBg; Controls.Add(t2);
        Panel rule = new Panel(); rule.Location = new Point(0, 80); rule.Size = new Size(520, 1); rule.BackColor = CLine; Controls.Add(rule);

        // 상태 카드
        Panel card = new Panel(); card.Location = new Point(20, 96); card.Size = new Size(480, 88); card.BackColor = Color.White; Controls.Add(card);
        card.Paint += delegate(object s, PaintEventArgs e)
        {
            using (Pen pen = new Pen(CLine)) e.Graphics.DrawRectangle(pen, 0, 0, card.Width - 1, card.Height - 1);
        };
        mark = new StatusMark(); mark.Location = new Point(20, 16); card.Controls.Add(mark);
        stText = new Label(); stText.Location = new Point(60, 16); stText.Size = new Size(408, 28); stText.Font = new Font("맑은 고딕", 12f, FontStyle.Bold);
        stText.ForeColor = CText; stText.BackColor = Color.White; card.Controls.Add(stText);
        stDetail = new Label(); stDetail.Location = new Point(60, 46); stDetail.Size = new Size(408, 32); stDetail.ForeColor = CMuted; stDetail.BackColor = Color.White; card.Controls.Add(stDetail);

        // 버튼 — 눈에 띄는 것은 기본 버튼 하나뿐
        btnOpen = NewButton("검수 화면 열기", 20, 200, 480, 48, CBlue, CBlueH, Color.White, new Font("맑은 고딕", 12f, FontStyle.Bold));
        btnHelp = NewButton("사용 방법", 20, 260, 236, 36, CGray, CGrayH, CText, Font);
        btnRestart = NewButton("다시 시작", 264, 260, 236, 36, CGray, CGrayH, CText, Font);
        btnOpen.Click += delegate { OpenBrowser(); };
        btnHelp.Click += delegate { OpenHelp(); };
        btnRestart.Click += delegate { RestartServer(); };

        // 진행 상황
        Label lblLog = new Label(); lblLog.Text = "진행 상황"; lblLog.Location = new Point(20, 312); lblLog.AutoSize = true; lblLog.ForeColor = CMuted; Controls.Add(lblLog);
        logBox = new RichTextBox(); logBox.Location = new Point(20, 332); logBox.Size = new Size(480, 72); logBox.ReadOnly = true; logBox.ScrollBars = RichTextBoxScrollBars.Vertical;
        logBox.DetectUrls = false; logBox.WordWrap = true; logBox.TabStop = false;
        logBox.BackColor = Color.White; logBox.ForeColor = CText; logBox.BorderStyle = BorderStyle.FixedSingle; logBox.Font = new Font("맑은 고딕", 9f); Controls.Add(logBox);

        // 바닥
        Label foot = new Label(); foot.Text = "이 PC에서만 열리며, 검사하는 파일은 PC 밖으로 나가지 않습니다."; foot.Location = new Point(20, 428); foot.AutoSize = true; foot.ForeColor = CMuted;
        foot.Font = new Font("맑은 고딕", 9f); Controls.Add(foot);
        btnExit = NewButton("프로그램 종료", 384, 420, 116, 32, CGray, CGrayH, CText, new Font("맑은 고딕", 9f));
        btnExit.Click += delegate { Close(); };

        ApplyState("starting", null);
    }

    void ApplyState(string state, string detail)
    {
        switch (state)
        {
            case "starting":
                mark.State = "starting"; mark.Invalidate(); stText.Text = "검수 프로그램을 시작하는 중입니다";
                stDetail.Text = "잠시만 기다려 주세요.";
                SetEnabled(btnOpen, false); SetEnabled(btnRestart, false); SetEnabled(btnHelp, true); SetEnabled(btnExit, true);
                break;
            case "running":
                mark.State = "running"; mark.Invalidate(); stText.Text = "검수 프로그램이 실행 중입니다";
                stDetail.Text = "브라우저에서 검수 화면이 열립니다.\r\n주소 " + url;
                SetEnabled(btnOpen, true); SetEnabled(btnRestart, true); SetEnabled(btnHelp, true); SetEnabled(btnExit, true);
                break;
            default: // stopped
                mark.State = "stopped"; mark.Invalidate(); stText.Text = "검수 프로그램이 멈췄습니다";
                stDetail.Text = string.IsNullOrEmpty(detail) ? "‘다시 시작’을 눌러 보세요." : detail;
                SetEnabled(btnOpen, false); SetEnabled(btnRestart, true); SetEnabled(btnHelp, true); SetEnabled(btnExit, true);
                break;
        }
    }

    void AddLog(string line)
    {
        // 콘솔로 실행할 때를 위한 안내 줄(제목·주소·"창을 닫으면 종료")은 이 창에서는 필요 없고 오해만 부르므로 보이지 않는다
        if (string.IsNullOrWhiteSpace(line) || Regex.IsMatch(line, "^=+$") || Regex.IsMatch(line, @"^\s*(도로대장 납품 검수 프로그램|주소:|이 창을 닫으면)")) return;
        logBox.AppendText(line.TrimEnd() + "\r\n");
        if (logBox.TextLength > 20000) logBox.Text = logBox.Text.Substring(logBox.TextLength - 12000);
        logBox.SelectionStart = logBox.TextLength; logBox.ScrollToCaret();
        recent.Add(line.Trim()); if (recent.Count > 6) recent.RemoveAt(0);
    }

    // ------------------------------------------------------------------ 서버
    string FindNode()
    {
        string own = Path.Combine(appDir, "runtime", "node.exe");
        if (File.Exists(own)) return own;
        return "node"; // 이 PC에 설치된 Node.js (개발 PC용)
    }

    void StartServer()
    {
        string script = Path.Combine(appDir, "delivery-checker", "server.js");
        if (!File.Exists(script))
        {
            ApplyState("stopped", "프로그램 파일이 없습니다. 압축을 끝까지 풀었는지 확인하세요.");
            AddLog("찾을 수 없음: " + script);
            return;
        }
        stopping = false; url = null; recent.Clear();
        ApplyState("starting", null);
        ProcessStartInfo psi = new ProcessStartInfo(FindNode(), "\"" + script + "\"");
        psi.UseShellExecute = false; psi.CreateNoWindow = true; psi.WorkingDirectory = appDir;
        psi.RedirectStandardOutput = true; psi.RedirectStandardError = true;
        psi.StandardOutputEncoding = Encoding.UTF8; psi.StandardErrorEncoding = Encoding.UTF8;
        psi.EnvironmentVariables["CHECKER_NO_OPEN"] = "1";   // 브라우저는 이 창이 직접 연다
        try
        {
            server = Process.Start(psi);
            JobGuard.Add(server);
        }
        catch (Exception ex)
        {
            ApplyState("stopped", "시작하지 못했습니다: " + ex.Message);
            AddLog("시작 실패: " + ex.Message);
            return;
        }
        Process me = server;
        me.OutputDataReceived += delegate(object s, DataReceivedEventArgs e) { if (e.Data != null) Ui(delegate { OnServerLine(me, e.Data); }); };
        me.ErrorDataReceived += delegate(object s, DataReceivedEventArgs e) { if (e.Data != null) Ui(delegate { AddLog(e.Data); }); };
        me.EnableRaisingEvents = true;
        me.Exited += delegate { Ui(delegate { OnServerExited(me); }); };
        me.BeginOutputReadLine(); me.BeginErrorReadLine();
    }

    void Ui(MethodInvoker a)
    {
        if (IsDisposed || !IsHandleCreated) return;
        try { BeginInvoke(a); } catch (Exception) { }
    }

    void OnServerLine(Process p, string line)
    {
        if (p != server) return;
        AddLog(line);
        Match m = Regex.Match(line, @"http://127\.0\.0\.1:(\d+)/");
        if (m.Success && url == null)
        {
            url = m.Value;
            AddLog("검수 프로그램이 시작되었습니다.");
            ApplyState("running", null);
            if (!openedOnce && shotPath == null) { openedOnce = true; OpenBrowser(); }
            if (shotPath != null) ScheduleShot();
        }
    }

    void OnServerExited(Process p)
    {
        if (p != server || stopping) return;
        string why = recent.Count > 0 ? string.Join("  ", recent.ToArray()) : "";
        if (why.Length > 160) why = why.Substring(0, 160) + "…";
        ApplyState("stopped", string.IsNullOrEmpty(why) ? "‘다시 시작’을 눌러 보세요." : why);
        AddLog("검수 서버가 끝났습니다.");
    }

    void StopServer()
    {
        stopping = true;
        Process p = server; server = null;
        if (p == null) return;
        try
        {
            if (!p.HasExited)
            {
                // 하위 프로세스까지 함께 끝낸다
                ProcessStartInfo k = new ProcessStartInfo("taskkill", "/PID " + p.Id + " /T /F");
                k.CreateNoWindow = true; k.UseShellExecute = false;
                using (Process kp = Process.Start(k)) { if (kp != null) kp.WaitForExit(3000); }
            }
        }
        catch (Exception) { }
        try { if (!p.HasExited) p.Kill(); } catch (Exception) { }
    }

    void RestartServer()
    {
        StopServer();
        logBox.Clear();
        StartServer();
    }

    void OpenBrowser()
    {
        if (url == null) return;
        try { Process.Start(new ProcessStartInfo(url) { UseShellExecute = true }); }
        catch (Exception ex) { MessageBox.Show("브라우저를 열지 못했습니다.\n주소를 직접 열어 주세요:\n" + url + "\n\n" + ex.Message, AppTitle, MessageBoxButtons.OK, MessageBoxIcon.Warning); }
    }

    void OpenHelp()
    {
        string f = Path.Combine(baseDir, "사용방법.txt");
        if (!File.Exists(f)) { MessageBox.Show("사용방법.txt 파일을 찾을 수 없습니다.", AppTitle, MessageBoxButtons.OK, MessageBoxIcon.Information); return; }
        try { Process.Start(new ProcessStartInfo(f) { UseShellExecute = true }); } catch (Exception) { }
    }

    // ------------------------------------------------------------------ 종료
    void OnFormClosing(object sender, FormClosingEventArgs e)
    {
        if (shotPath == null && !closeConfirmed && server != null && !stopping && e.CloseReason == CloseReason.UserClosing)
        {
            DialogResult r = MessageBox.Show("검수 프로그램을 종료할까요?\n검수 중이면 중단됩니다.", AppTitle, MessageBoxButtons.YesNo, MessageBoxIcon.Question);
            if (r != DialogResult.Yes) { e.Cancel = true; return; }
        }
        closeConfirmed = true;
        StopServer();
    }

    // ------------------------------------------------------------------ 시험용
    void ScheduleShot()
    {
        if (shotTimer != null) return;
        shotTimer = new System.Windows.Forms.Timer(); shotTimer.Interval = 1500;
        shotTimer.Tick += delegate
        {
            shotTimer.Stop();
            try
            {
                // 화면에서 직접 복사한다(DrawToBitmap 은 RichTextBox 안의 글자를 그리지 못한다)
                TopMost = true; Activate();
                Application.DoEvents(); Thread.Sleep(300);
                using (Bitmap bmp = new Bitmap(Width, Height))
                {
                    using (Graphics g = Graphics.FromImage(bmp)) g.CopyFromScreen(Left, Top, 0, 0, bmp.Size);
                    bmp.Save(shotPath, System.Drawing.Imaging.ImageFormat.Png);
                }
            }
            catch (Exception ex) { File.WriteAllText(shotPath + ".err.txt", ex.ToString()); }
            Close();
        };
        shotTimer.Start();
    }
}
