import os, sys, unittest, datetime as dt
sys.path.insert(0, os.path.dirname(__file__))
import kpi_report as k

class T(unittest.TestCase):
    def test_build_runs_on_repo_data(self):
        text = k.build(dt.date(2027, 1, 15))
        self.assertIn("30万ライン", text)
        self.assertIn("ボトルネック", text)

    def test_bottleneck_small_sample_not_judged(self):
        targets = [{"month": "2027-01", "line": "plan", "visitors_per_day": "60", "free_reports": "600", "paywall_to_purchase": "0.025"}]
        cur = {"week_end": "2027-01-07", "ga4_users": "420", "free_report_shown": "150", "paywall_shown": "50", "purchases": "0"}
        out = "\n".join(k.bottleneck(cur, targets))
        self.assertIn("偶然と区別できない", out)

    def test_bottleneck_visitors_first(self):
        targets = [{"month": "2027-01", "line": "plan", "visitors_per_day": "60", "free_reports": "600", "paywall_to_purchase": "0.025"}]
        cur = {"week_end": "2027-01-07", "ga4_users": "100", "free_report_shown": "35", "paywall_shown": "200", "purchases": "5"}
        self.assertIn("集客（訪問者）：4.2倍", k.bottleneck(cur, targets)[2])

if __name__ == "__main__":
    unittest.main()
