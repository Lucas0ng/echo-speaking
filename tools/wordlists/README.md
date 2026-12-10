# 词表

`ngsl-spoken-1.2.csv`：NGSL-Spoken 1.2，最常用的 721 个口语词。每行一个词：第一个是原形，后面是它的变形（复数、三单、过去式等）。来自官方页面 <https://newgeneralservicelist.com/ngsl-spoken> 的「alphabetized and lemmatized for teaching」版本，只把换行符改成了 Unix 格式，内容没动。

许可和出处：New General Service List-Spoken by Browne, C. and Culligan, B., is licensed under a [Creative Commons Attribution-ShareAlike 4.0 International License](https://creativecommons.org/licenses/by-sa/4.0/). Browne, C., Culligan, B. (2013). The New General Service List - Spoken. Retrieved from http://www.newgeneralservicelist.com

课程内容用 `tools/check_vocab.py` 对照这份词表检查。

`ngsl-1.2.csv`：NGSL 1.2，2,809 个最常用的英语词，列为 `lemma,rank,forms,definition`：频率排名、变形和官方的简单英语释义。Look Up 用它检查释义里的词是不是常用词、做词形还原，Basic 1000 用排名前 1000 的词。来自官方页面 <https://www.newgeneralservicelist.com/new-general-service-list> 的词表和释义文件，合并成一个文件。

许可和出处：The New General Service List by Browne, C., Culligan, B. and Phillips, J., is licensed under a [Creative Commons Attribution-ShareAlike 4.0 International License](https://creativecommons.org/licenses/by-sa/4.0/). Browne, C., Culligan, B., Phillips, J. (2013). The New General Service List. Retrieved from http://www.newgeneralservicelist.com
