import java.io.File;
import net.sf.jasperreports.engine.JasperCompileManager;
import net.sf.jasperreports.engine.JasperReport;
import net.sf.jasperreports.engine.util.JRLoader;
import net.sf.jasperreports.engine.xml.JRXmlWriter;

public class JasperTool {
    public static void main(String[] args) {
        if (args.length < 3) {
            System.err.println("Uso: JasperTool <decompile|compile> <entrada> <salida>");
            System.exit(2);
        }
        String cmd = args[0].toLowerCase();
        String inPath = args[1];
        String outPath = args[2];
        try {
            if ("decompile".equals(cmd)) {
                Object obj = JRLoader.loadObject(new File(inPath));
                if (!(obj instanceof JasperReport)) {
                    throw new IllegalArgumentException("El archivo no es un JasperReport compilado valido.");
                }
                JasperReport report = (JasperReport) obj;
                JRXmlWriter.writeReport(report, outPath, "UTF-8");
                System.out.println("OK_DECOMPILE:" + report.getName());
            } else if ("compile".equals(cmd)) {
                JasperCompileManager.compileReportToFile(inPath, outPath);
                System.out.println("OK_COMPILE:" + outPath);
            } else {
                System.err.println("Comando desconocido: " + cmd);
                System.exit(2);
            }
        } catch (Throwable t) {
            System.err.println("ERROR:" + t.getClass().getSimpleName() + ": " + t.getMessage());
            t.printStackTrace(System.err);
            System.exit(1);
        }
    }
}
