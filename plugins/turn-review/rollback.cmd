@echo off
rem Double-click: go back to the version of Turn Review that was installed before this one.
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0manage.ps1" rollback %*
