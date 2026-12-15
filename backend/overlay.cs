using System;
using System.Collections.Generic;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Input;
using System.Windows.Interop;
using System.Windows.Media;
using System.Windows.Media.Animation;
using System.Windows.Media.Effects;
using System.Windows.Shapes;
using System.Windows.Threading;

namespace DshCuOverlay
{
    public class OverlayMessage
    {
        public string phase { get; set; }
        public string label { get; set; }
        public string detail { get; set; }
        public string meta { get; set; }
        public string action { get; set; }
        public double[] target { get; set; }
        public double[] windowRect { get; set; }
        public double[] dragEnd { get; set; }
        public string windowTitle { get; set; }
        public string toolAction { get; set; }
        public bool animations { get; set; }
        public bool cursor { get; set; }
        public bool canStop { get; set; }
        public string[] steps { get; set; }
        public int stepCount { get; set; }
        public double durationMs { get; set; }
        public bool visible { get; set; }
        public int taskbarPid { get; set; }
        public int receiptSeconds { get; set; }
        public bool taskbarBadge { get; set; }
        public bool trayFallback { get; set; }
    }

    public static class Program
    {
        [STAThread]
        public static void Main(string[] args)
        {
            string stopEventName = null;
            for (int i = 0; i < args.Length; i++)
            {
                if (args[i] == "--stop-event" && i + 1 < args.Length) stopEventName = args[i + 1];
            }

            StyleKit.Log("start stopEvent=" + (stopEventName ?? "(none)"));
            var app = new Application();
            app.ShutdownMode = ShutdownMode.OnExplicitShutdown;
            var controller = new OverlayController(stopEventName);
            app.Run();
            controller.Close();
        }
    }

    internal static class StyleKit
    {
        public static readonly FontFamily UiFont = new FontFamily("Segoe UI Variable Text, Segoe UI, Microsoft YaHei UI");
        public static readonly SolidColorBrush Ink = BrushOf("#F4F7FF");
        public static readonly SolidColorBrush Muted = BrushOf("#A8B4C8");
        public static readonly SolidColorBrush Faint = BrushOf("#66748A");
        public static readonly SolidColorBrush Line = BrushOf("#24FFFFFF");

        public static Color ColorOf(string hex)
        {
            try { return (Color)ColorConverter.ConvertFromString(hex); }
            catch { return Colors.White; }
        }

        public static SolidColorBrush BrushOf(string hex)
        {
            var brush = new SolidColorBrush(ColorOf(hex));
            brush.Freeze();
            return brush;
        }

        public static DropShadowEffect Glow(string hex, double opacity, double blur)
        {
            return new DropShadowEffect
            {
                Color = ColorOf(hex),
                BlurRadius = blur,
                ShadowDepth = 0,
                Opacity = opacity,
            };
        }

        public static TextBlock Label(string text, double size, Brush brush)
        {
            return new TextBlock
            {
                Text = text,
                FontFamily = UiFont,
                FontSize = size,
                Foreground = brush,
                VerticalAlignment = VerticalAlignment.Center,
                TextTrimming = TextTrimming.CharacterEllipsis,
            };
        }

        public static void Log(string message)
        {
            try
            {
                File.AppendAllText(
                    System.IO.Path.Combine(System.IO.Path.GetTempPath(), "dsh-cu-overlay.log"),
                    DateTime.Now.ToString("HH:mm:ss.fff") + " " + message + "\r\n",
                    Encoding.UTF8);
            }
            catch { }
        }
    }

    public class OverlayController
    {
        private readonly Dispatcher dispatcher;
        private readonly EdgeWindow edge;
        private readonly CardWindow card;
        private readonly string stopEventName;
        private EventWaitHandle stopEvent;
        private readonly TaskbarBadge badge;
        private readonly TrayIcon tray;
        private readonly UserHook userHook;
        private OverlayMessage doneMessage;
        private bool locallyStopped;

        public OverlayController(string stopEventName)
        {
            this.stopEventName = stopEventName;
            if (!string.IsNullOrEmpty(stopEventName))
            {
                try { stopEvent = new EventWaitHandle(false, EventResetMode.ManualReset, stopEventName); }
                catch (Exception error) { StyleKit.Log("stop event failed: " + error.Message); }
            }

            dispatcher = Dispatcher.CurrentDispatcher;
            edge = new EdgeWindow();
            card = new CardWindow(this);
            badge = new TaskbarBadge();
            tray = new TrayIcon(this);
            userHook = new UserHook(this);

            // Create the native handles now; both windows stay hidden until the first status.
            edge.Show();
            edge.Hide();
            card.Show();
            card.Hide();

            var reader = new Thread(ReadLoop);
            reader.IsBackground = true;
            reader.Name = "dsh-cu-overlay-stdin";
            reader.Start();
        }

        public void Apply(OverlayMessage message)
        {
            if (message == null) return;
            string phase = message.phase ?? "";
            if (phase == "resume") locallyStopped = false;
            if (locallyStopped && phase != "paused") return;
            if (message.visible == false || phase == "resume" || phase == "idle" || phase == "hidden")
            {
                userHook.SetEnabled(false);
                edge.HideOverlay();
                card.HideOverlay();
                ClearDoneMark();
                return;
            }

            userHook.SetEnabled(phase == "acting");
            if (phase != "done") ClearDoneMark();
            edge.ShowOverlay(message);
            card.ShowOverlay(message);
        }

        public void ShowDoneMark(OverlayMessage message)
        {
            doneMessage = message;
            try { if (message.taskbarBadge) badge.Show(message); } catch (Exception error) { StyleKit.Log("taskbar badge failed: " + error.Message); }
            try { if (message.trayFallback) tray.Show(message); } catch (Exception error) { StyleKit.Log("tray failed: " + error.Message); }
        }

        public void ClearDoneMark()
        {
            doneMessage = null;
            try { badge.Clear(); } catch { }
            try { tray.Hide(); } catch { }
        }

        public void ReopenDone()
        {
            if (doneMessage == null) return;
            card.ShowOverlay(doneMessage);
        }

        public void DismissDone()
        {
            ClearDoneMark();
            card.HideOverlay();
        }

        public void StopClicked()
        {
            if (locallyStopped) return;
            locallyStopped = true;
            StyleKit.Log("stop clicked");
            userHook.SetEnabled(false);
            try { if (stopEvent != null) stopEvent.Set(); }
            catch (Exception error) { StyleKit.Log("stop set failed: " + error.Message); }

            ClearDoneMark();
            edge.ShowPaused();
            card.ShowPaused();
        }

        /** A physical button press, wheel event or key press means the user took over. */
        public void UserTakeover()
        {
            StyleKit.Log("user takeover");
            userHook.SetEnabled(false);
            StopClicked();
        }

        public void ToggleSteps()
        {
            card.ToggleSteps();
        }

        private void ReadLoop()
        {
            try
            {
                using (var input = new StreamReader(Console.OpenStandardInput(), new UTF8Encoding(false)))
                {
                    var json = new JavaScriptSerializer();
                    json.MaxJsonLength = 1024 * 1024;
                    string line;
                    while ((line = input.ReadLine()) != null)
                    {
                        if (line.Trim().Length == 0) continue;
                        OverlayMessage message = null;
                        try { message = json.Deserialize<OverlayMessage>(line); }
                        catch (Exception error) { StyleKit.Log("json failed: " + error.Message); continue; }
                        OverlayMessage captured = message;
                        dispatcher.BeginInvoke(new Action(delegate { Apply(captured); }));
                    }
                }
            }
            catch (Exception error)
            {
                StyleKit.Log("stdin failed: " + error.Message);
            }

            try
            {
                dispatcher.BeginInvoke(new Action(delegate { Application.Current.Shutdown(); }));
            }
            catch { }
        }

        public void Close()
        {
            try { userHook.Dispose(); } catch { }
            try { if (stopEvent != null) stopEvent.Close(); } catch { }
            try { badge.Clear(); } catch { }
            try { tray.Dispose(); } catch { }
            try { edge.Close(); } catch { }
            try { card.Close(); } catch { }
        }
    }

    public class EdgeWindow : Window
    {
        private readonly Border edgeBorder;
        private readonly Canvas layer;
        private readonly Rectangle targetBox;
        private readonly Border targetLabel;
        private readonly TextBlock targetText;
        private readonly Canvas cursor;
        private readonly Ellipse cursorRing;
        private readonly Border cursorTag;
        private readonly DispatcherTimer cursorTimer;
        private readonly Rectangle windowBox;
        private readonly Canvas virtualPointer;
        private readonly Ellipse ripple;
        private readonly Line dragLine;
        private readonly DispatcherTimer virtualTimer;
        private readonly DispatcherTimer rippleTimer;
        private Point? lastVirtualPoint;
        private string currentColor = "#5b8cff";
        private bool animations = true;
        private bool cursorVisible;

        public EdgeWindow()
        {
            WindowStyle = WindowStyle.None;
            AllowsTransparency = true;
            Background = Brushes.Transparent;
            Topmost = true;
            ShowInTaskbar = false;
            ShowActivated = false;
            Focusable = false;
            IsHitTestVisible = false;
            ResizeMode = ResizeMode.NoResize;
            Left = SystemParameters.VirtualScreenLeft;
            Top = SystemParameters.VirtualScreenTop;
            Width = SystemParameters.VirtualScreenWidth;
            Height = SystemParameters.VirtualScreenHeight;

            edgeBorder = new Border
            {
                BorderThickness = new Thickness(4),
                BorderBrush = StyleKit.BrushOf("#5b8cff"),
                CornerRadius = new CornerRadius(2),
                Opacity = .8,
                Effect = StyleKit.Glow("#5b8cff", .5, 34),
            };

            layer = new Canvas { IsHitTestVisible = false };

            targetBox = new Rectangle
            {
                Stroke = StyleKit.BrushOf("#5b8cff"),
                StrokeThickness = 1.5,
                RadiusX = 9,
                RadiusY = 9,
                Fill = Brushes.Transparent,
                Visibility = Visibility.Collapsed,
                Opacity = .9,
                Effect = StyleKit.Glow("#5b8cff", .5, 18),
            };

            targetText = StyleKit.Label("点击", 10, StyleKit.Ink);
            targetLabel = new Border
            {
                Background = StyleKit.BrushOf("#E60A0E16"),
                BorderBrush = StyleKit.Line,
                BorderThickness = new Thickness(1),
                CornerRadius = new CornerRadius(6),
                Padding = new Thickness(5, 2, 5, 2),
                Child = targetText,
                Visibility = Visibility.Collapsed,
            };

            cursorRing = new Ellipse
            {
                Width = 32,
                Height = 32,
                Stroke = StyleKit.BrushOf("#5b8cff"),
                StrokeThickness = 1.5,
                Effect = StyleKit.Glow("#5b8cff", .55, 22),
            };

            var tagText = StyleKit.Label("DSH", 8, StyleKit.Ink);
            tagText.FontWeight = FontWeights.SemiBold;
            cursorTag = new Border
            {
                Background = StyleKit.BrushOf("#E6090D15"),
                BorderBrush = StyleKit.Line,
                BorderThickness = new Thickness(1),
                CornerRadius = new CornerRadius(4),
                Padding = new Thickness(4, 1, 4, 1),
                Child = tagText,
            };

            cursor = new Canvas { Width = 32, Height = 32, Visibility = Visibility.Collapsed };
            cursor.Children.Add(cursorRing);
            Canvas.SetLeft(cursorTag, 27);
            Canvas.SetTop(cursorTag, 25);
            cursor.Children.Add(cursorTag);

            layer.Children.Add(targetBox);
            layer.Children.Add(targetLabel);
            layer.Children.Add(cursor);

            windowBox = new Rectangle
            {
                Stroke = StyleKit.BrushOf("#5b8cff"),
                StrokeThickness = 1.5,
                RadiusX = 8,
                RadiusY = 8,
                Fill = Brushes.Transparent,
                Visibility = Visibility.Collapsed,
                Opacity = .7,
                Effect = StyleKit.Glow("#5b8cff", .35, 22),
            };
            dragLine = new Line
            {
                Stroke = StyleKit.BrushOf("#5b8cff"),
                StrokeThickness = 2,
                StrokeDashArray = new DoubleCollection { 4, 3 },
                Visibility = Visibility.Collapsed,
                IsHitTestVisible = false,
            };
            virtualPointer = new Canvas { Width = 32, Height = 32, Visibility = Visibility.Collapsed, IsHitTestVisible = false };
            var virtualRing = new Ellipse
            {
                Width = 32,
                Height = 32,
                Stroke = StyleKit.BrushOf("#5b8cff"),
                StrokeThickness = 1.5,
                Effect = StyleKit.Glow("#5b8cff", .55, 22),
            };
            virtualPointer.Children.Add(virtualRing);
            ripple = new Ellipse
            {
                Width = 64,
                Height = 64,
                Stroke = StyleKit.BrushOf("#5b8cff"),
                StrokeThickness = 2,
                Visibility = Visibility.Collapsed,
                IsHitTestVisible = false,
                RenderTransformOrigin = new Point(0.5, 0.5),
            };

            layer.Children.Insert(0, windowBox);
            layer.Children.Add(dragLine);
            layer.Children.Add(virtualPointer);
            layer.Children.Add(ripple);

            var root = new Grid();
            root.Children.Add(edgeBorder);
            root.Children.Add(layer);
            Content = root;

            SourceInitialized += OnSourceReady;
            cursorTimer = new DispatcherTimer { Interval = TimeSpan.FromMilliseconds(30) };
            cursorTimer.Tick += delegate { UpdateCursor(); };
            virtualTimer = new DispatcherTimer { Interval = TimeSpan.FromMilliseconds(1200) };
            virtualTimer.Tick += delegate { virtualTimer.Stop(); virtualPointer.Visibility = Visibility.Collapsed; };
            rippleTimer = new DispatcherTimer { Interval = TimeSpan.FromMilliseconds(460) };
            rippleTimer.Tick += delegate { rippleTimer.Stop(); ripple.Visibility = Visibility.Collapsed; };
        }

        private void OnSourceReady(object sender, EventArgs e)
        {
            var hwnd = new WindowInteropHelper(this).Handle;
            int style = Native.GetWindowLong(hwnd, Native.GWL_EXSTYLE);
            Native.SetWindowLong(hwnd, Native.GWL_EXSTYLE,
                style | Native.WS_EX_TRANSPARENT | Native.WS_EX_NOACTIVATE | Native.WS_EX_TOOLWINDOW | Native.WS_EX_LAYERED);
        }

        public void ShowOverlay(OverlayMessage message)
        {
            animations = message.animations;
            SetPhase(message.phase, animations);
            ShowWindowHull(message);

            if (message.phase == "acting" && message.target != null && message.target.Length == 4)
            {
                ShowTarget(message.target, message.detail, animations);
                if (animations)
                {
                    ShowVirtualPointer(message.target);
                    ShowRipple(message.target);
                }
                if (message.dragEnd != null && message.dragEnd.Length >= 2)
                {
                    ShowDragLine(message.target, message.dragEnd);
                }
                else
                {
                    dragLine.Visibility = Visibility.Collapsed;
                }
            }
            else
            {
                targetBox.BeginAnimation(UIElement.OpacityProperty, null);
                targetBox.Visibility = Visibility.Collapsed;
                targetLabel.Visibility = Visibility.Collapsed;
                dragLine.Visibility = Visibility.Collapsed;
                virtualPointer.Visibility = Visibility.Collapsed;
                ripple.Visibility = Visibility.Collapsed;
                lastVirtualPoint = null;
            }

            bool wantCursor = message.cursor && (message.phase == "acting" || message.phase == "thinking");
            SetCursor(wantCursor);

            if (!IsVisible) Show();
            Topmost = true;

            if (wantCursor && !cursorTimer.IsEnabled) cursorTimer.Start();
            if (!wantCursor && cursorTimer.IsEnabled) cursorTimer.Stop();
        }

        public void HideOverlay()
        {
            cursorTimer.Stop();
            virtualTimer.Stop();
            rippleTimer.Stop();
            cursorVisible = false;
            Hide();
        }

        public void ShowPaused()
        {
            SetPhase("paused", animations);
            windowBox.Visibility = Visibility.Collapsed;
            targetBox.BeginAnimation(UIElement.OpacityProperty, null);
            targetBox.Visibility = Visibility.Collapsed;
            targetLabel.Visibility = Visibility.Collapsed;
            dragLine.Visibility = Visibility.Collapsed;
            virtualPointer.Visibility = Visibility.Collapsed;
            ripple.Visibility = Visibility.Collapsed;
            SetCursor(false);
            if (!IsVisible) Show();
            Topmost = true;
        }

        private void SetPhase(string phase, bool animate)
        {
            string color = "#5b8cff";
            double total = 2.8;
            int iterations = 0;

            if (phase == "acting") { color = "#5b8cff"; total = 1.6; }
            else if (phase == "thinking") { color = "#5b8cff"; total = 2.8; }
            else if (phase == "waiting") { color = "#ffb020"; total = 1.4; }
            else if (phase == "error") { color = "#ff6b6b"; total = 1.0; iterations = 3; }
            else if (phase == "done") { color = "#3ddc97"; total = 0; }
            else if (phase == "paused") { color = "#8b95a8"; total = 0; }

            currentColor = color;
            edgeBorder.BorderBrush = StyleKit.BrushOf(color);
            edgeBorder.Effect = StyleKit.Glow(color, .5, 34);
            edgeBorder.BeginAnimation(UIElement.OpacityProperty, null);

            if (total <= 0)
            {
                // Terminal states (done/paused): acknowledge with the state
                // color, then fade the frame away. The receipt is the lasting
                // signal; a permanent full-screen edge is visual noise.
                edgeBorder.Visibility = Visibility.Visible;
                edgeBorder.Opacity = phase == "done" ? .72 : .55;
                var fade = new DoubleAnimation
                {
                    From = edgeBorder.Opacity,
                    To = 0,
                    Duration = TimeSpan.FromSeconds(1.2),
                    FillBehavior = FillBehavior.Stop,
                };
                fade.Completed += delegate
                {
                    edgeBorder.Visibility = Visibility.Collapsed;
                    edgeBorder.Opacity = 0;
                };
                edgeBorder.BeginAnimation(UIElement.OpacityProperty, fade);
                return;
            }

            edgeBorder.Visibility = Visibility.Visible;
            if (!animate)
            {
                edgeBorder.Opacity = .78;
                return;
            }

            var animation = new DoubleAnimation
            {
                From = .55,
                To = 1,
                Duration = TimeSpan.FromSeconds(total / 2.0),
                AutoReverse = true,
                RepeatBehavior = iterations > 0 ? new RepeatBehavior(iterations) : RepeatBehavior.Forever,
            };
            edgeBorder.BeginAnimation(UIElement.OpacityProperty, animation);
        }

        private void ShowWindowHull(OverlayMessage message)
        {
            string phase = message.phase ?? "";
            bool show = message.windowRect != null && message.windowRect.Length >= 4
                && (phase == "acting" || phase == "thinking" || phase == "waiting" || phase == "error");
            if (!show)
            {
                windowBox.Visibility = Visibility.Collapsed;
                return;
            }
            Point topLeft = layer.PointFromScreen(new Point(message.windowRect[0], message.windowRect[1]));
            Point bottomRight = layer.PointFromScreen(new Point(message.windowRect[0] + message.windowRect[2], message.windowRect[1] + message.windowRect[3]));
            double x = Math.Min(topLeft.X, bottomRight.X);
            double y = Math.Min(topLeft.Y, bottomRight.Y);
            windowBox.Width = Math.Abs(bottomRight.X - topLeft.X);
            windowBox.Height = Math.Abs(bottomRight.Y - topLeft.Y);
            Canvas.SetLeft(windowBox, x);
            Canvas.SetTop(windowBox, y);
            windowBox.Stroke = StyleKit.BrushOf(currentColor);
            windowBox.Effect = StyleKit.Glow(currentColor, .35, 22);
            windowBox.Visibility = Visibility.Visible;
            windowBox.BeginAnimation(UIElement.OpacityProperty, null);
            if (animations)
            {
                windowBox.Opacity = .7;
                windowBox.BeginAnimation(UIElement.OpacityProperty, new DoubleAnimation
                {
                    From = 0,
                    To = .75,
                    Duration = TimeSpan.FromMilliseconds(260),
                    FillBehavior = FillBehavior.HoldEnd,
                });
            }
            else
            {
                windowBox.Opacity = .7;
            }
        }

        private void ShowTarget(double[] target, string detail, bool animate)
        {
            Point topLeft = layer.PointFromScreen(new Point(target[0], target[1]));
            Point bottomRight = layer.PointFromScreen(new Point(target[0] + target[2], target[1] + target[3]));
            double x = Math.Min(topLeft.X, bottomRight.X);
            double y = Math.Min(topLeft.Y, bottomRight.Y);
            double width = Math.Abs(bottomRight.X - topLeft.X);
            double height = Math.Abs(bottomRight.Y - topLeft.Y);

            targetBox.Width = width;
            targetBox.Height = height;
            Canvas.SetLeft(targetBox, x);
            Canvas.SetTop(targetBox, y);
            targetBox.Stroke = StyleKit.BrushOf(currentColor);
            targetBox.Effect = StyleKit.Glow(currentColor, .5, 18);
            targetBox.Visibility = Visibility.Visible;
            targetBox.BeginAnimation(UIElement.OpacityProperty, null);

            targetText.Text = string.IsNullOrEmpty(detail) ? "点击" : detail;
            targetLabel.Measure(new Size(double.PositiveInfinity, double.PositiveInfinity));
            Canvas.SetLeft(targetLabel, x + (width - targetLabel.DesiredSize.Width) / 2.0);
            Canvas.SetTop(targetLabel, y + height + 8);
            targetLabel.Visibility = Visibility.Visible;

            if (animate)
            {
                var pulse = new DoubleAnimation
                {
                    From = .7,
                    To = 1,
                    Duration = TimeSpan.FromSeconds(1.1),
                    AutoReverse = true,
                    RepeatBehavior = RepeatBehavior.Forever,
                };
                targetBox.BeginAnimation(UIElement.OpacityProperty, pulse);
            }
            else
            {
                targetBox.Opacity = .9;
            }
        }

        private Point CenterLocal(double[] rect)
        {
            return layer.PointFromScreen(new Point(rect[0] + rect[2] / 2.0, rect[1] + rect[3] / 2.0));
        }

        private void ShowVirtualPointer(double[] target)
        {
            Point local = CenterLocal(target);
            Point from = lastVirtualPoint ?? new Point(local.X - 80, local.Y + 48);
            Native.POINT point;
            if (Native.GetCursorPos(out point))
            {
                try { from = layer.PointFromScreen(new Point(point.X, point.Y)); }
                catch { }
            }
            lastVirtualPoint = local;
            virtualPointer.Visibility = Visibility.Visible;
            Canvas.SetLeft(virtualPointer, from.X - 16);
            Canvas.SetTop(virtualPointer, from.Y - 16);
            var ease = new CubicEase { EasingMode = EasingMode.EaseOut };
            var duration = TimeSpan.FromMilliseconds(200);
            virtualPointer.BeginAnimation(Canvas.LeftProperty, new DoubleAnimation(from.X - 16, local.X - 16, duration) { EasingFunction = ease, FillBehavior = FillBehavior.HoldEnd });
            virtualPointer.BeginAnimation(Canvas.TopProperty, new DoubleAnimation(from.Y - 16, local.Y - 16, duration) { EasingFunction = ease, FillBehavior = FillBehavior.HoldEnd });
            virtualTimer.Stop();
            virtualTimer.Start();
        }

        private void ShowRipple(double[] target)
        {
            Point center = CenterLocal(target);
            ripple.Stroke = StyleKit.BrushOf(currentColor);
            ripple.Visibility = Visibility.Visible;
            Canvas.SetLeft(ripple, center.X - 32);
            Canvas.SetTop(ripple, center.Y - 32);
            var scale = new ScaleTransform(1.5, 1.5);
            ripple.RenderTransform = scale;
            var ease = new CubicEase { EasingMode = EasingMode.EaseOut };
            var grow = new DoubleAnimation(0.2, 1.5, TimeSpan.FromMilliseconds(380)) { EasingFunction = ease, FillBehavior = FillBehavior.Stop };
            scale.BeginAnimation(ScaleTransform.ScaleXProperty, grow);
            scale.BeginAnimation(ScaleTransform.ScaleYProperty, grow.Clone());
            ripple.BeginAnimation(UIElement.OpacityProperty, new DoubleAnimation(.75, 0, TimeSpan.FromMilliseconds(420)) { FillBehavior = FillBehavior.HoldEnd });
            rippleTimer.Stop();
            rippleTimer.Start();
        }

        private void ShowDragLine(double[] target, double[] end)
        {
            Point from = CenterLocal(target);
            Point to = layer.PointFromScreen(new Point(end[0], end[1]));
            dragLine.Stroke = StyleKit.BrushOf(currentColor);
            dragLine.X1 = from.X;
            dragLine.Y1 = from.Y;
            dragLine.X2 = to.X;
            dragLine.Y2 = to.Y;
            dragLine.Visibility = Visibility.Visible;
            dragLine.BeginAnimation(UIElement.OpacityProperty, null);
            dragLine.Opacity = .9;
            if (animations)
            {
                dragLine.Opacity = 0;
                dragLine.BeginAnimation(UIElement.OpacityProperty, new DoubleAnimation(0, .9, TimeSpan.FromMilliseconds(180)) { FillBehavior = FillBehavior.HoldEnd });
            }
        }

        private void SetCursor(bool visible)
        {
            cursorVisible = visible;
            cursor.Visibility = visible ? Visibility.Visible : Visibility.Collapsed;
            if (visible)
            {
                if (!cursorTimer.IsEnabled) cursorTimer.Start();
                UpdateCursor();
            }
            else
            {
                cursorTimer.Stop();
            }
        }

        private void UpdateCursor()
        {
            if (!cursorVisible) return;
            Native.POINT point;
            if (!Native.GetCursorPos(out point)) return;
            try
            {
                Point local = layer.PointFromScreen(new Point(point.X, point.Y));
                Canvas.SetLeft(cursor, local.X - 16);
                Canvas.SetTop(cursor, local.Y - 16);
            }
            catch { }
        }
    }

    public class CardWindow : Window
    {
        private readonly OverlayController controller;
        private readonly Border shell;
        private readonly StackPanel mini;
        private readonly Ellipse dot;
        private readonly TextBlock miniPhase;
        private readonly TextBlock miniDetail;
        private readonly TextBlock miniMeta;
        private readonly Border stopButton;
        private readonly Grid receipt;
        private readonly Border receiptIcon;
        private readonly TextBlock receiptIconText;
        private readonly TextBlock receiptLabel;
        private readonly TextBlock receiptDetail;
        private readonly TextBlock receiptMeta;
        private readonly Border actionButton;
        private readonly TextBlock actionText;
        private readonly StackPanel steps;
        private readonly Border closeButton;
        private readonly DispatcherTimer autoHide;
        private OverlayMessage current;
        private bool stepsOpen;
        private bool bottomRight;

        public CardWindow(OverlayController controller)
        {
            this.controller = controller;
            WindowStyle = WindowStyle.None;
            AllowsTransparency = true;
            Background = Brushes.Transparent;
            Topmost = true;
            ShowInTaskbar = false;
            ShowActivated = false;
            Focusable = false;
            ResizeMode = ResizeMode.NoResize;
            SizeToContent = SizeToContent.WidthAndHeight;
            WindowStartupLocation = WindowStartupLocation.Manual;

            shell = new Border
            {
                Margin = new Thickness(12),
                CornerRadius = new CornerRadius(18),
                Background = StyleKit.BrushOf("#E60A0E16"),
                BorderBrush = StyleKit.Line,
                BorderThickness = new Thickness(1),
                Padding = new Thickness(12, 10, 12, 10),
                Effect = new DropShadowEffect
                {
                    Color = Colors.Black,
                    BlurRadius = 26,
                    ShadowDepth = 0,
                    Opacity = .55,
                },
            };

            var root = new StackPanel();

            mini = new StackPanel { Orientation = Orientation.Horizontal, Height = 30 };
            dot = new Ellipse { Width = 8, Height = 8, Fill = StyleKit.BrushOf("#5b8cff"), Margin = new Thickness(0, 0, 8, 0), VerticalAlignment = VerticalAlignment.Center };
            miniPhase = StyleKit.Label("执行中", 12, StyleKit.Ink);
            miniPhase.FontWeight = FontWeights.SemiBold;
            miniDetail = StyleKit.Label("点击「动态」", 12, StyleKit.Muted);
            miniDetail.MaxWidth = 260;
            miniDetail.Margin = new Thickness(8, 0, 0, 0);
            miniMeta = StyleKit.Label("第 3 步 · 8.2s", 10, StyleKit.Faint);
            miniMeta.Margin = new Thickness(10, 0, 0, 0);
            stopButton = new Border
            {
                Width = 24,
                Height = 24,
                Margin = new Thickness(8, 0, 0, 0),
                CornerRadius = new CornerRadius(7),
                Background = StyleKit.BrushOf("#14FFFFFF"),
                BorderBrush = StyleKit.Line,
                BorderThickness = new Thickness(1),
                Cursor = Cursors.Hand,
                VerticalAlignment = VerticalAlignment.Center,
                Child = new Rectangle { Width = 7, Height = 7, RadiusX = 1.4, RadiusY = 1.4, Fill = StyleKit.Ink, HorizontalAlignment = HorizontalAlignment.Center, VerticalAlignment = VerticalAlignment.Center },
            };
            stopButton.MouseLeftButtonDown += delegate { controller.StopClicked(); };
            stopButton.MouseEnter += delegate { stopButton.Background = StyleKit.BrushOf("#26FFFFFF"); };
            stopButton.MouseLeave += delegate { stopButton.Background = StyleKit.BrushOf("#14FFFFFF"); };

            mini.Children.Add(dot);
            mini.Children.Add(miniPhase);
            mini.Children.Add(miniDetail);
            mini.Children.Add(miniMeta);
            mini.Children.Add(stopButton);

            receipt = new Grid { Width = 486, Visibility = Visibility.Collapsed };
            receipt.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
            receipt.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
            receipt.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
            receipt.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });

            receiptIcon = new Border
            {
                Width = 30,
                Height = 30,
                CornerRadius = new CornerRadius(15),
                BorderThickness = new Thickness(1),
                Margin = new Thickness(0, 0, 10, 0),
                VerticalAlignment = VerticalAlignment.Center,
            };
            receiptIconText = new TextBlock
            {
                FontFamily = StyleKit.UiFont,
                FontSize = 13,
                FontWeight = FontWeights.Bold,
                HorizontalAlignment = HorizontalAlignment.Center,
                VerticalAlignment = VerticalAlignment.Center,
                Text = "✓",
            };
            receiptIcon.Child = receiptIconText;

            var copy = new StackPanel { VerticalAlignment = VerticalAlignment.Center };
            var line = new StackPanel { Orientation = Orientation.Horizontal };
            receiptLabel = StyleKit.Label("已完成", 12, StyleKit.Ink);
            receiptLabel.FontWeight = FontWeights.SemiBold;
            receiptDetail = StyleKit.Label("4 步 · 12.4s", 11, StyleKit.Muted);
            receiptDetail.Margin = new Thickness(8, 0, 0, 0);
            line.Children.Add(receiptLabel);
            line.Children.Add(receiptDetail);
            receiptMeta = StyleKit.Label("最后：点击「动态」", 10, StyleKit.Faint);
            receiptMeta.Margin = new Thickness(0, 2, 0, 0);
            copy.Children.Add(line);
            copy.Children.Add(receiptMeta);

            actionButton = new Border
            {
                CornerRadius = new CornerRadius(8),
                Padding = new Thickness(7, 5, 7, 5),
                Background = Brushes.Transparent,
                Cursor = Cursors.Hand,
                VerticalAlignment = VerticalAlignment.Center,
            };
            actionText = StyleKit.Label("查看步骤 ›", 10, StyleKit.Muted);
            actionButton.Child = actionText;
            actionButton.MouseLeftButtonDown += delegate { controller.ToggleSteps(); };
            actionButton.MouseEnter += delegate { actionButton.Background = StyleKit.BrushOf("#14FFFFFF"); };
            actionButton.MouseLeave += delegate { actionButton.Background = Brushes.Transparent; };

            closeButton = new Border
            {
                Width = 20,
                Height = 20,
                Margin = new Thickness(4, 0, 0, 0),
                CornerRadius = new CornerRadius(6),
                Background = Brushes.Transparent,
                Cursor = Cursors.Hand,
                VerticalAlignment = VerticalAlignment.Center,
                Child = new TextBlock
                {
                    Text = "×",
                    FontFamily = StyleKit.UiFont,
                    FontSize = 14,
                    Foreground = StyleKit.Faint,
                    HorizontalAlignment = HorizontalAlignment.Center,
                    VerticalAlignment = VerticalAlignment.Center,
                },
            };
            closeButton.MouseLeftButtonDown += delegate { CloseReceipt(); };
            closeButton.MouseEnter += delegate { closeButton.Background = StyleKit.BrushOf("#14FFFFFF"); };
            closeButton.MouseLeave += delegate { closeButton.Background = Brushes.Transparent; };

            autoHide = new DispatcherTimer { Interval = TimeSpan.FromSeconds(6) };
            autoHide.Tick += delegate { OnAutoHide(); };

            Grid.SetColumn(receiptIcon, 0);
            Grid.SetColumn(copy, 1);
            Grid.SetColumn(actionButton, 2);
            Grid.SetColumn(closeButton, 3);
            receipt.Children.Add(receiptIcon);
            receipt.Children.Add(copy);
            receipt.Children.Add(actionButton);
            receipt.Children.Add(closeButton);

            steps = new StackPanel { Visibility = Visibility.Collapsed, Margin = new Thickness(0, 10, 0, 0) };
            var divider = new Border { Height = 1, Background = StyleKit.Line, Margin = new Thickness(0, 0, 0, 8) };
            var stepsTitle = StyleKit.Label("步骤", 10, StyleKit.Faint);
            stepsTitle.Margin = new Thickness(0, 0, 0, 4);
            steps.Children.Add(divider);
            steps.Children.Add(stepsTitle);

            root.Children.Add(mini);
            root.Children.Add(receipt);
            root.Children.Add(steps);
            shell.Child = root;
            Content = shell;

            SizeChanged += delegate { UpdatePosition(); };
            SourceInitialized += OnSourceReady;
        }

        private void OnSourceReady(object sender, EventArgs e)
        {
            var hwnd = new WindowInteropHelper(this).Handle;
            int style = Native.GetWindowLong(hwnd, Native.GWL_EXSTYLE);
            Native.SetWindowLong(hwnd, Native.GWL_EXSTYLE, style | Native.WS_EX_NOACTIVATE | Native.WS_EX_TOOLWINDOW);
            HwndSource.FromHwnd(hwnd).AddHook(CardHook);
        }

        private IntPtr CardHook(IntPtr hwnd, int msg, IntPtr wParam, IntPtr lParam, ref bool handled)
        {
            if (msg == Native.WM_MOUSEACTIVATE)
            {
                handled = true;
                return new IntPtr(Native.MA_NOACTIVATE);
            }
            return IntPtr.Zero;
        }

        public void ShowOverlay(OverlayMessage message)
        {
            current = message;
            autoHide.Stop();
            string phase = message.phase ?? "";
            int receiptSeconds = message.receiptSeconds;
            if (receiptSeconds < 0) receiptSeconds = 6;
            autoHide.Interval = TimeSpan.FromSeconds(receiptSeconds > 0 ? receiptSeconds : 6);

            if (phase == "acting" || phase == "thinking") ShowMini(message);
            else ShowReceipt(message);

            if (!IsVisible) Show();
            Topmost = true;
            UpdatePosition();
            if (phase == "done" && receiptSeconds != 0) autoHide.Start();
        }

        public void HideOverlay()
        {
            autoHide.Stop();
            Hide();
        }

        public void ShowPaused()
        {
            if (current == null)
            {
                current = new OverlayMessage
                {
                    phase = "paused",
                    label = "已暂停",
                    detail = "用户已停止后续操作",
                    meta = "在当前会话发送新消息即可恢复",
                    action = "查看",
                    steps = new string[0],
                    visible = true,
                };
            }
            else
            {
                current.phase = "paused";
                current.label = "已暂停";
                current.detail = "用户已停止后续操作";
                current.meta = "在当前会话发送新消息即可恢复";
                current.action = "查看";
                current.canStop = false;
            }

            ShowReceipt(current);
            if (!IsVisible) Show();
            Topmost = true;
            bottomRight = true;
            UpdatePosition();
        }

        public void ToggleSteps()
        {
            if (current == null) return;
            if (current.steps == null || current.steps.Length == 0) return;

            stepsOpen = !stepsOpen;
            steps.Visibility = stepsOpen ? Visibility.Visible : Visibility.Collapsed;
            actionText.Text = stepsOpen ? "收起步骤 ‹" : "查看步骤 ›";
            UpdateLayout();
            UpdatePosition();
        }

        private void ShowMini(OverlayMessage message)
        {
            mini.Visibility = Visibility.Visible;
            receipt.Visibility = Visibility.Collapsed;
            steps.Visibility = Visibility.Collapsed;
            stepsOpen = false;
            bottomRight = false;

            string color = message.phase == "thinking" ? "#5b8cff" : "#5b8cff";
            dot.Fill = StyleKit.BrushOf(color);
            shell.BorderBrush = StyleKit.BrushOf(color);
            miniPhase.Text = message.label ?? "执行中";
            miniDetail.Text = message.detail ?? "";
            miniMeta.Text = message.meta ?? "";
            stopButton.Visibility = message.canStop ? Visibility.Visible : Visibility.Collapsed;

            var pulse = new DoubleAnimation
            {
                From = .35,
                To = 1,
                Duration = TimeSpan.FromSeconds(1),
                AutoReverse = true,
                RepeatBehavior = RepeatBehavior.Forever,
            };
            dot.BeginAnimation(UIElement.OpacityProperty, pulse);
        }

        private void ShowReceipt(OverlayMessage message)
        {
            mini.Visibility = Visibility.Collapsed;
            receipt.Visibility = Visibility.Visible;
            steps.Visibility = Visibility.Collapsed;
            stepsOpen = false;
            bottomRight = false;

            string color = "#3ddc97";
            string icon = "✓";
            string action = "查看步骤 ›";
            if (message.phase == "waiting") { color = "#ffb020"; icon = "!"; action = "查看 ›"; }
            else if (message.phase == "error") { color = "#ff6b6b"; icon = "!"; action = "查看 ›"; }
            else if (message.phase == "paused") { color = "#8b95a8"; icon = "Ⅱ"; action = "查看 ›"; }

            shell.BorderBrush = StyleKit.BrushOf(color);
            receiptIcon.BorderBrush = StyleKit.BrushOf(color);
            receiptIcon.Background = StyleKit.BrushOf(WithAlpha(color, 0x26));
            receiptIconText.Text = icon;
            receiptIconText.Foreground = StyleKit.BrushOf(color);
            receiptLabel.Text = message.label ?? "已完成";
            receiptDetail.Text = message.detail ?? "";
            receiptMeta.Text = message.meta ?? "";
            actionText.Text = action;
            actionButton.Visibility = (message.steps != null && message.steps.Length > 0) ? Visibility.Visible : Visibility.Collapsed;

            BuildSteps(message.steps);
        }

        private void BuildSteps(string[] list)
        {
            while (steps.Children.Count > 2) steps.Children.RemoveAt(2);
            if (list == null) return;

            int start = Math.Max(0, list.Length - 6);
            for (int i = start; i < list.Length; i++)
            {
                var row = StyleKit.Label("· " + list[i], 10.5, StyleKit.Muted);
                row.Margin = new Thickness(0, 2, 0, 0);
                steps.Children.Add(row);
            }
        }

        private void UpdatePosition()
        {
            try
            {
                UpdateLayout();
                double width = ActualWidth > 0 ? ActualWidth : 486;
                if (bottomRight)
                {
                    Left = SystemParameters.WorkArea.Right - width - 16;
                    Top = SystemParameters.WorkArea.Bottom - ActualHeight - 16;
                }
                else
                {
                    Left = (SystemParameters.PrimaryScreenWidth - width) / 2.0;
                    Top = 52;
                }
            }
            catch { }
        }

        private void OnAutoHide()
        {
            autoHide.Stop();
            if (current == null || current.phase != "done") return;
            Hide();
            controller.ShowDoneMark(current);
        }

        private void CloseReceipt()
        {
            autoHide.Stop();
            Hide();
            if (current != null && current.phase == "done") controller.DismissDone();
        }

        private static string WithAlpha(string hex, byte alpha)
        {
            Color color = StyleKit.ColorOf(hex);
            return "#" + alpha.ToString("X2") + color.R.ToString("X2") + color.G.ToString("X2") + color.B.ToString("X2");
        }
    }

    internal static class DoneText
    {
        public static string Summary(OverlayMessage message)
        {
            string detail = message == null ? "" : (message.detail ?? "");
            string meta = message == null ? "" : (message.meta ?? "");
            string text = "DSH 已完成";
            if (detail.Length > 0) text += " · " + detail;
            if (meta.Length > 0) text += " · " + meta;
            return text;
        }

        public static string Truncate(string text, int max)
        {
            if (string.IsNullOrEmpty(text)) return "DSH 已完成";
            return text.Length <= max ? text : text.Substring(0, max - 1) + "…";
        }
    }

    internal static class IconFactory
    {
        public static IntPtr CreateCheckIcon()
        {
            using (var bitmap = new System.Drawing.Bitmap(32, 32))
            {
                using (var graphics = System.Drawing.Graphics.FromImage(bitmap))
                {
                    graphics.SmoothingMode = System.Drawing.Drawing2D.SmoothingMode.AntiAlias;
                    graphics.Clear(System.Drawing.Color.Transparent);
                    using (var brush = new System.Drawing.SolidBrush(System.Drawing.Color.FromArgb(61, 220, 151)))
                    {
                        graphics.FillEllipse(brush, 1, 1, 30, 30);
                    }
                    using (var pen = new System.Drawing.Pen(System.Drawing.Color.White, 3.6f))
                    {
                        pen.StartCap = System.Drawing.Drawing2D.LineCap.Round;
                        pen.EndCap = System.Drawing.Drawing2D.LineCap.Round;
                        pen.LineJoin = System.Drawing.Drawing2D.LineJoin.Round;
                        graphics.DrawLines(pen, new[]
                        {
                            new System.Drawing.PointF(8.5f, 16.5f),
                            new System.Drawing.PointF(14f, 22f),
                            new System.Drawing.PointF(23.5f, 10.5f),
                        });
                    }
                }
                return bitmap.GetHicon();
            }
        }
    }

    [ComImport, Guid("56FDF344-FD6D-11d0-958A-006097C9A090"), ClassInterface(ClassInterfaceType.None)]
    internal class TaskbarList
    {
    }

    [ComImport, Guid("EA1AFB91-9E28-4B86-90E9-9E9F8A5EEA84"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    internal interface ITaskbarList3
    {
        void HrInit();
        void AddTab(IntPtr hwnd);
        void DeleteTab(IntPtr hwnd);
        void ActivateTab(IntPtr hwnd);
        void SetActiveAlt(IntPtr hwnd);
        void MarkFullscreenWindow(IntPtr hwnd, [MarshalAs(UnmanagedType.Bool)] bool fullscreen);
        void SetProgressValue(IntPtr hwnd, ulong completed, ulong total);
        void SetProgressState(IntPtr hwnd, int flags);
        void RegisterTab(IntPtr hwndTab, IntPtr hwndMdi);
        void UnregisterTab(IntPtr hwndTab);
        void SetTabOrder(IntPtr hwndTab, IntPtr hwndInsertBefore);
        void SetTabActive(IntPtr hwndTab, IntPtr hwndMdi, uint reserved);
        void ThumbBarAddButtons(IntPtr hwnd, uint count, IntPtr buttons);
        void ThumbBarUpdateButtons(IntPtr hwnd, uint count, IntPtr buttons);
        void ThumbBarSetImageList(IntPtr hwnd, IntPtr imageList);
        void SetOverlayIcon(IntPtr hwnd, IntPtr icon, [MarshalAs(UnmanagedType.LPWStr)] string description);
        void SetThumbnailTooltip(IntPtr hwnd, [MarshalAs(UnmanagedType.LPWStr)] string tip);
        void SetThumbnailClip(IntPtr hwnd, IntPtr clip);
    }

    internal sealed class TaskbarBadge
    {
        private ITaskbarList3 taskbar;
        private IntPtr icon;
        private IntPtr hwnd;

        public void Show(OverlayMessage message)
        {
            if (message == null || message.taskbarPid <= 0) return;
            IntPtr target = Native.FindWindowByPid(message.taskbarPid);
            if (target == IntPtr.Zero) return;

            if (taskbar == null)
            {
                taskbar = (ITaskbarList3)new TaskbarList();
                taskbar.HrInit();
            }
            if (icon == IntPtr.Zero) icon = IconFactory.CreateCheckIcon();
            hwnd = target;
            taskbar.SetOverlayIcon(hwnd, icon, "DSH 已完成");
            taskbar.SetThumbnailTooltip(hwnd, DoneText.Summary(message));
        }

        public void Clear()
        {
            try
            {
                if (taskbar != null && hwnd != IntPtr.Zero)
                {
                    taskbar.SetOverlayIcon(hwnd, IntPtr.Zero, "");
                    taskbar.SetThumbnailTooltip(hwnd, "");
                }
            }
            catch { }
            hwnd = IntPtr.Zero;
            if (icon != IntPtr.Zero)
            {
                Native.DestroyIcon(icon);
                icon = IntPtr.Zero;
            }
        }
    }

    internal sealed class TrayIcon : IDisposable
    {
        private readonly OverlayController controller;
        private System.Windows.Forms.NotifyIcon notify;
        private IntPtr iconHandle;
        private System.Drawing.Icon icon;

        public TrayIcon(OverlayController controller)
        {
            this.controller = controller;
        }

        public void Show(OverlayMessage message)
        {
            if (notify == null)
            {
                iconHandle = IconFactory.CreateCheckIcon();
                icon = System.Drawing.Icon.FromHandle(iconHandle);

                var menu = new System.Windows.Forms.ContextMenuStrip();
                menu.Items.Add("查看完成详情", null, delegate { controller.ReopenDone(); });
                menu.Items.Add(new System.Windows.Forms.ToolStripSeparator());
                menu.Items.Add("关闭完成提示", null, delegate { controller.DismissDone(); });

                notify = new System.Windows.Forms.NotifyIcon
                {
                    Icon = icon,
                    ContextMenuStrip = menu,
                    Visible = false,
                };
                notify.MouseClick += delegate(object sender, System.Windows.Forms.MouseEventArgs e)
                {
                    if (e.Button == System.Windows.Forms.MouseButtons.Left) controller.ReopenDone();
                };
            }

            notify.Text = DoneText.Truncate(DoneText.Summary(message), 63);
            notify.Visible = true;
        }

        public void Hide()
        {
            if (notify != null) notify.Visible = false;
        }

        public void Dispose()
        {
            if (notify != null)
            {
                notify.Visible = false;
                notify.Dispose();
                notify = null;
            }
            if (icon != null)
            {
                icon.Dispose();
                icon = null;
            }
            if (iconHandle != IntPtr.Zero)
            {
                Native.DestroyIcon(iconHandle);
                iconHandle = IntPtr.Zero;
            }
        }
    }

    internal sealed class UserHook : IDisposable
    {
        private readonly OverlayController controller;
        private Native.HookProc mouseProc;
        private Native.HookProc keyboardProc;
        private IntPtr mouseHook;
        private IntPtr keyboardHook;
        private bool enabled;
        private bool fired;

        public UserHook(OverlayController controller)
        {
            this.controller = controller;
        }

        public void SetEnabled(bool value)
        {
            if (value == enabled) return;
            enabled = value;
            fired = false;
            if (value) Start();
            else Stop();
        }

        private void Start()
        {
            try
            {
                IntPtr module = Native.GetModuleHandle(null);
                if (mouseHook == IntPtr.Zero)
                {
                    mouseProc = MouseProc;
                    mouseHook = Native.SetWindowsHookEx(Native.WH_MOUSE_LL, mouseProc, module, 0);
                }
                if (keyboardHook == IntPtr.Zero)
                {
                    keyboardProc = KeyboardProc;
                    keyboardHook = Native.SetWindowsHookEx(Native.WH_KEYBOARD_LL, keyboardProc, module, 0);
                }
                StyleKit.Log("user hook installed mouse=" + mouseHook.ToInt64() + " keyboard=" + keyboardHook.ToInt64());
            }
            catch (Exception error)
            {
                StyleKit.Log("user hook failed: " + error.Message);
            }
        }

        private void Stop()
        {
            try { if (mouseHook != IntPtr.Zero) { Native.UnhookWindowsHookEx(mouseHook); mouseHook = IntPtr.Zero; } } catch { }
            try { if (keyboardHook != IntPtr.Zero) { Native.UnhookWindowsHookEx(keyboardHook); keyboardHook = IntPtr.Zero; } } catch { }
        }

        private IntPtr MouseProc(int nCode, IntPtr wParam, IntPtr lParam)
        {
            try
            {
                if (enabled && nCode >= 0 && !fired && Native.IsMouseTakeoverMessage(wParam.ToInt32()))
                {
                    var info = (Native.MSLLHOOKSTRUCT)Marshal.PtrToStructure(lParam, typeof(Native.MSLLHOOKSTRUCT));
                    if ((info.Flags & Native.LLMHF_INJECTED) == 0)
                    {
                        fired = true;
                        StyleKit.Log("user hook: real mouse input");
                        controller.UserTakeover();
                    }
                }
            }
            catch { }
            return Native.CallNextHookEx(IntPtr.Zero, nCode, wParam, lParam);
        }

        private IntPtr KeyboardProc(int nCode, IntPtr wParam, IntPtr lParam)
        {
            try
            {
                int message = wParam.ToInt32();
                if (enabled && nCode >= 0 && !fired && (message == Native.WM_KEYDOWN || message == Native.WM_SYSKEYDOWN))
                {
                    var info = (Native.KBDLLHOOKSTRUCT)Marshal.PtrToStructure(lParam, typeof(Native.KBDLLHOOKSTRUCT));
                    if ((info.Flags & Native.LLKHF_INJECTED) == 0)
                    {
                        fired = true;
                        StyleKit.Log("user hook: real keyboard input");
                        controller.UserTakeover();
                    }
                }
            }
            catch { }
            return Native.CallNextHookEx(IntPtr.Zero, nCode, wParam, lParam);
        }

        public void Dispose()
        {
            enabled = false;
            Stop();
        }
    }

    internal static class Native
    {
        public const int GWL_EXSTYLE = -20;
        public const int WS_EX_TRANSPARENT = 0x20;
        public const int WS_EX_TOOLWINDOW = 0x80;
        public const int WS_EX_LAYERED = 0x80000;
        public const int WS_EX_NOACTIVATE = 0x08000000;
        public const int WM_MOUSEACTIVATE = 0x21;
        public const int MA_NOACTIVATE = 3;

        [StructLayout(LayoutKind.Sequential)]
        public struct POINT
        {
            public int X;
            public int Y;
        }

        [DllImport("user32.dll")]
        public static extern int GetWindowLong(IntPtr hWnd, int nIndex);

        [DllImport("user32.dll")]
        public static extern int SetWindowLong(IntPtr hWnd, int nIndex, int dwNewLong);

        [DllImport("user32.dll")]
        public static extern bool GetCursorPos(out POINT point);

        public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);

        [DllImport("user32.dll")]
        public static extern bool EnumWindows(EnumWindowsProc callback, IntPtr lParam);

        [DllImport("user32.dll")]
        public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint processId);

        [DllImport("user32.dll")]
        public static extern bool IsWindowVisible(IntPtr hWnd);

        [DllImport("user32.dll", CharSet = CharSet.Unicode)]
        public static extern int GetWindowText(IntPtr hWnd, StringBuilder text, int count);

        [DllImport("user32.dll")]
        public static extern bool DestroyIcon(IntPtr hIcon);

        public const int WH_MOUSE_LL = 14;
        public const int WH_KEYBOARD_LL = 13;
        public const int WM_KEYDOWN = 0x100;
        public const int WM_SYSKEYDOWN = 0x104;
        public const int WM_LBUTTONDOWN = 0x201;
        public const int WM_RBUTTONDOWN = 0x204;
        public const int WM_MBUTTONDOWN = 0x207;
        public const int WM_MOUSEWHEEL = 0x20A;
        public const int WM_XBUTTONDOWN = 0x20B;
        public const int WM_MOUSEHWHEEL = 0x20E;
        public const int LLMHF_INJECTED = 0x1;
        public const int LLKHF_INJECTED = 0x10;

        public static bool IsMouseTakeoverMessage(int message)
        {
            return message == WM_LBUTTONDOWN || message == WM_RBUTTONDOWN ||
                message == WM_MBUTTONDOWN || message == WM_XBUTTONDOWN ||
                message == WM_MOUSEWHEEL || message == WM_MOUSEHWHEEL;
        }

        public delegate IntPtr HookProc(int nCode, IntPtr wParam, IntPtr lParam);

        [DllImport("user32.dll", SetLastError = true)]
        public static extern IntPtr SetWindowsHookEx(int idHook, HookProc callback, IntPtr module, uint threadId);

        [DllImport("user32.dll", SetLastError = true)]
        public static extern bool UnhookWindowsHookEx(IntPtr hook);

        [DllImport("user32.dll")]
        public static extern IntPtr CallNextHookEx(IntPtr hook, int nCode, IntPtr wParam, IntPtr lParam);

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
        public static extern IntPtr GetModuleHandle(string moduleName);

        [StructLayout(LayoutKind.Sequential)]
        public struct MSLLHOOKSTRUCT
        {
            public POINT Point;
            public uint MouseData;
            public uint Flags;
            public uint Time;
            public IntPtr ExtraInfo;
        }

        [StructLayout(LayoutKind.Sequential)]
        public struct KBDLLHOOKSTRUCT
        {
            public uint VkCode;
            public uint ScanCode;
            public uint Flags;
            public uint Time;
            public IntPtr ExtraInfo;
        }

        public static IntPtr FindWindowByPid(int pid)
        {
            IntPtr found = IntPtr.Zero;
            EnumWindows(delegate(IntPtr hWnd, IntPtr lParam)
            {
                uint windowPid;
                GetWindowThreadProcessId(hWnd, out windowPid);
                if (windowPid != (uint)pid) return true;
                if (!IsWindowVisible(hWnd)) return true;
                var text = new StringBuilder(512);
                GetWindowText(hWnd, text, text.Capacity);
                if (text.Length == 0) return true;
                found = hWnd;
                return false;
            }, IntPtr.Zero);
            return found;
        }
    }
}
