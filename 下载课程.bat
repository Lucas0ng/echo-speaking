@echo off
setlocal EnableExtensions
chcp 65001 >nul
cd /d "%~dp0"
set "PYTHONUTF8=1"
set "PYTHONIOENCODING=utf-8"
if not exist ".venv\Scripts\python.exe" (
  echo 请先双击 start.bat 装好环境，再来下载课程。
  pause
  exit /b 1
)
".venv\Scripts\python.exe" tools\download_lessons.py %*
if not exist "data\dict\lexicon.sqlite" (
  echo 正在准备英文词库……
  ".venv\Scripts\python.exe" tools\build_lexicon.py
)
echo 下载结束。刷新浏览器即可看到新下载的课程音频。
pause
exit /b 0
